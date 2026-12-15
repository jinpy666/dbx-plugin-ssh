#!/usr/bin/env python3
"""Parallel download lanes: edge-path smoke against the SSH test container.

Large plain downloads (>= 32 MiB) read through several SFTP channels. The
throughput win is measured by sftp_throughput_bench.py; this pins what can go
wrong:

  0. a >= 64 MiB upload (1 MiB chunks) followed by a full download round-trip
     matches sha256 end to end;
  1. resume from an offset in the middle of a segment is byte-exact;
  2. abandoning/cancelling many downloads does not leak channels (the server
     allows ~10 sessions per connection; a leak shows up as lanes failing to
     open, which the sidecar logs);
  3. two downloads interleaved chunk-by-chunk both verify;
  4. a remote file truncated mid-download fails cleanly (a lane degrades, the
     single-handle fallback must not spin on zero-length chunks forever).

Usage:
    DBX_PLUGIN_SIDECAR=<sh wrapper that appends sidecar stderr to $LANES_LOG> \
        LANES_LOG=/tmp/lanes.err python3 scripts/smoke_download_lanes.py
"""

from __future__ import annotations

import argparse
import hashlib
import os
import secrets
import shutil
import sys
import tempfile
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))
import perf_baseline_test as perf
from sidecar_client import SidecarClient, lifecycle_params

MIB = 1024 * 1024


def next_chunk(client: SidecarClient, task_id: str, offset: int) -> tuple[bytes, int, bool]:
    result = client.request("sftp/download/next", {"taskId": task_id, "offset": offset}, timeout=120)
    frames = perf.pop_binary(client, f"sftp/download/{task_id}")
    if not frames:
        raise AssertionError(f"no binary payload at offset {offset}")
    data = frames[-1][1][8:]
    return data, int(result.get("nextOffset", offset + len(data))), bool(result.get("eof"))


def pull_all(client: SidecarClient, task_id: str, offset: int) -> bytes:
    out = bytearray()
    while True:
        data, offset, eof = next_chunk(client, task_id, offset)
        out += data
        if eof:
            client.request("sftp/download/finish", {"taskId": task_id}, timeout=30)
            return bytes(out)


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--binary", default=None)
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=2222)
    parser.add_argument("--user", default="sshuser")
    parser.add_argument("--password", default="DbxTest2026")
    args = parser.parse_args()

    data_dir = tempfile.mkdtemp(prefix="dbx-lanes-data-")
    client = SidecarClient.start(binary=args.binary, timeout=30, data_dir=data_dir)
    failures: list[str] = []
    session_id = ""
    log_mark = None

    def check(name: str, ok: bool, detail: str = "") -> None:
        print(f"    {'PASS' if ok else 'FAIL'} {name}{(' — ' + detail) if detail else ''}")
        if not ok:
            failures.append(name)

    try:
        client.initialize()
        client.request("connection/connect", lifecycle_params({
            "id": "lanes-conn", "name": "lanes", "db_type": "ssh", "host": args.host,
            "port": args.port, "username": args.user, "password": args.password,
            "external_config": {"authentication": "password"}}))
        session_id = client.request("ssh/session/open", {
            "connectionId": "lanes-conn", "workbenchId": "lanes", "cols": 120, "rows": 30},
            timeout=60, on_event=perf.auto_accept_challenge)["sessionId"]
        client.request("local/preferences/set", {"transfer_compress_mode": "off"})
        home = (client.request("ssh/exec", {"sessionId": session_id, "command": "echo $HOME"},
                               timeout=30).get("output") or "").strip() or "/config"
        remote = f"{home}/.dbx-lanes-{secrets.token_hex(4)}.bin"
        data = secrets.token_bytes(70 * MIB + 4321)
        digest = hashlib.sha256(data).hexdigest()
        perf.case_upload(client, session_id, remote, data, digest)

        perf.step("0. >= 64 MiB upload + full download sha256 round-trip")
        roundtrip = client.request("sftp/download/start", {"sessionId": session_id, "remotePath": remote},
                                   timeout=60)["taskId"]
        roundtrip_digest = hashlib.sha256(pull_all(client, roundtrip, 0)).hexdigest()
        check("70 MiB upload + full download sha256 matches",
              len(data) >= 64 * MIB and roundtrip_digest == digest,
              f"{len(data)} bytes, {roundtrip_digest[:16]}...")

        perf.step("1. resume from a mid-segment offset")
        for offset in (33 * MIB + 12345, 4 * MIB, 4 * MIB + 1, len(data) - 700):
            task = client.request("sftp/download/start", {"sessionId": session_id, "remotePath": remote,
                                                         "offset": offset}, timeout=60)["taskId"]
            got = pull_all(client, task, offset)
            check(f"resume at {offset}", got == data[offset:], f"{len(got)} of {len(data) - offset} bytes")

        perf.step("2. abandon/cancel repeatedly (channel leak check)")
        for _round in range(8):
            task = client.request("sftp/download/start", {"sessionId": session_id, "remotePath": remote},
                                  timeout=60)["taskId"]
            offset = 0
            for _ in range(3):
                _, offset, _ = next_chunk(client, task, offset)
            client.request("sftp/transfer/cancel", {"taskId": task, "reason": "smoke"}, timeout=30)
        task = client.request("sftp/download/start", {"sessionId": session_id, "remotePath": remote},
                              timeout=60)["taskId"]
        check("full download after 8 abandoned ones", hashlib.sha256(pull_all(client, task, 0)).hexdigest() == digest)

        perf.step("3. two downloads interleaved")
        tasks = [client.request("sftp/download/start", {"sessionId": session_id, "remotePath": remote},
                                timeout=60)["taskId"] for _ in range(2)]
        state = [{"offset": 0, "hash": hashlib.sha256(), "eof": False} for _ in tasks]
        while not all(item["eof"] for item in state):
            for task, item in zip(tasks, state):
                if item["eof"]:
                    continue
                chunk, item["offset"], item["eof"] = next_chunk(client, task, item["offset"])
                item["hash"].update(chunk)
                if item["eof"]:
                    client.request("sftp/download/finish", {"taskId": task}, timeout=30)
        check("both interleaved downloads match", all(item["hash"].hexdigest() == digest for item in state))

        log = os.environ.get("LANES_LOG")
        log_mark = Path(log).stat().st_size if log and Path(log).exists() else None
        perf.step("4. remote file truncated mid-download")
        task = client.request("sftp/download/start", {"sessionId": session_id, "remotePath": remote},
                              timeout=60)["taskId"]
        offset = 0
        for _ in range(2):
            _, offset, _ = next_chunk(client, task, offset)
        time.sleep(1.5)  # let the lanes buffer ahead
        client.request("ssh/exec", {"sessionId": session_id, "command": f"truncate -s 6M '{remote}'"}, timeout=30)
        outcome = "kept going without an error"
        for _ in range(400):  # a healthy 70 MiB download is ~70 chunks (1 MiB each); a spin would never end
            try:
                _, offset, eof = next_chunk(client, task, offset)
            except Exception as error:
                outcome = f"error: {str(error)[:90]}"
                break
            if eof:
                break
        check("truncation surfaces as an error", outcome.startswith("error"), outcome)
        client.request("sftp/transfer/cancel", {"taskId": task, "reason": "smoke"}, timeout=30)
    finally:
        if session_id:
            try:
                client.request("sftp/delete", {"sessionId": session_id, "path": remote}, timeout=30)
            except Exception:
                pass
        client.close()
        shutil.rmtree(data_dir, ignore_errors=True)

    if log_mark is not None:
        text = Path(os.environ["LANES_LOG"]).read_bytes().decode(errors="replace")
        before, after = text[:log_mark], text[log_mark:]
        bad = [line for line in before.splitlines()
               if "download lane failed" in line or "no download lane could open" in line]
        check("no lane failures or open failures before the truncation step", not bad, bad[0] if bad else "")
        check("truncation exercised the degrade path", "degrading to single-stream" in after)
    if failures:
        print(f"\nFAILED: {', '.join(failures)}")
        sys.exit(1)
    print("\nall download-lane edge checks passed")


if __name__ == "__main__":
    main()
