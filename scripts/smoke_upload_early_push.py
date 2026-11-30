#!/usr/bin/env python3
"""Early-push (push while still receiving) failure-path smoke.

Large plain uploads (>= 32 MiB, no compression/lzpack/sudo/latin-1/resume)
start the remote push as soon as the first chunk lands. The throughput win is
covered by sftp_throughput_bench.py; this script pins the paths that can go
wrong, against the real SSH test container (127.0.0.1:2222, user `sshuser`):

  1. integrity: odd sizes round-trip byte-exact (SHA-256 on the remote file);
  2. cancel mid-staging removes the remote `.part` and leaves no task behind;
  3. a cancelled overwrite leaves the original target untouched;
  4. an unwritable target surfaces an `sftp/upload/error` *during* staging,
     not after the last byte;
  5. closing the session while staging cleans up the same way.

Usage:
    DBX_PLUGIN_SIDECAR=backend/target/release/dbx-plugin-ssh \
        python3 scripts/smoke_upload_early_push.py [--port 2222]
"""

from __future__ import annotations

import argparse
import hashlib
import secrets
import shutil
import struct
import sys
import tempfile
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))
import perf_baseline_test as perf
from sidecar_client import SidecarClient, SidecarError, lifecycle_params

CHUNK = 256 * 1024
MIB = 1024 * 1024


def send_chunks(client: SidecarClient, task_id: str, data: bytes, start: int, stop: int,
                stop_on_error: bool = False) -> int:
    """Stop-and-wait chunk sender (ack per chunk). Returns the next offset, or
    the offset where an upload error event interrupted it."""
    offset = start
    while offset < min(stop, len(data)):
        chunk = data[offset:offset + CHUNK]
        client.send_binary(f"sftp/upload/{task_id}", struct.pack(">Q", offset) + chunk)
        deadline = time.monotonic() + 30
        while True:
            error = next((e for e in client.events if e.get("method") == "sftp/upload/error"
                          and e.get("params", {}).get("taskId") == task_id), None)
            if error is not None:
                if stop_on_error:
                    return offset
                raise AssertionError(f"unexpected upload error at {offset}: {error['params']}")
            ack = next((e for e in client.events if e.get("method") == "sftp/upload/ack"
                        and e.get("params", {}).get("taskId") == task_id
                        and e.get("params", {}).get("offset") == offset), None)
            if ack is not None:
                break
            if time.monotonic() > deadline:
                raise AssertionError(f"no ack at offset {offset}")
            try:
                client.timeout = 5.0
                client._pump(None)
            except SidecarError:
                pass
            finally:
                client.timeout = 30.0
        client.events = [e for e in client.events if e.get("method") != "sftp/upload/ack"]
        offset += len(chunk)
    return offset


def sh(client: SidecarClient, session_id: str, command: str) -> str:
    result = client.request("ssh/exec", {"sessionId": session_id, "command": command}, timeout=60)
    return (result.get("output") or "").strip()


def leftovers(client: SidecarClient, session_id: str, directory: str) -> list[str]:
    listing = sh(client, session_id, f"ls -A '{directory}' 2>/dev/null")
    return [name for name in listing.split() if name.endswith(".part") or ".part" in name]


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--binary", default=None)
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=2222)
    parser.add_argument("--user", default="sshuser")
    parser.add_argument("--password", default="DbxTest2026")
    args = parser.parse_args()

    data_dir = tempfile.mkdtemp(prefix="dbx-early-data-")
    client = SidecarClient.start(binary=args.binary, timeout=30, data_dir=data_dir)
    session_id = ""
    work_dir = ""
    failures: list[str] = []

    def check(name: str, ok: bool, detail: str = "") -> None:
        print(f"    {'PASS' if ok else 'FAIL'} {name}{(' — ' + detail) if detail else ''}")
        if not ok:
            failures.append(name)

    try:
        client.initialize()
        client.request("connection/connect", lifecycle_params({
            "id": "early-conn", "name": "early", "db_type": "ssh", "host": args.host,
            "port": args.port, "username": args.user, "password": args.password,
            "external_config": {"authentication": "password"}}))
        session_id = client.request("ssh/session/open", {
            "connectionId": "early-conn", "workbenchId": "early", "cols": 120, "rows": 30},
            timeout=60, on_event=perf.auto_accept_challenge)["sessionId"]
        client.request("local/preferences/set", {"transfer_compress_mode": "off"})
        home = sh(client, session_id, "echo $HOME") or "/config"
        work_dir = f"{home}/.dbx-early-{secrets.token_hex(4)}"
        sh(client, session_id, f"mkdir -p '{work_dir}'")

        perf.step("1. integrity at segment-boundary-hostile sizes")
        for size in (32 * MIB, 33 * MIB + 12345, 41 * MIB + 1):
            data = secrets.token_bytes(size)
            target = f"{work_dir}/ok-{size}.bin"
            perf.case_upload(client, session_id, target, data, hashlib.sha256(data).hexdigest())
            check(f"sha256 {size} bytes", True)

        perf.step("2. cancel mid-staging cleans the remote temp file")
        data = secrets.token_bytes(64 * MIB)
        target = f"{work_dir}/cancel.bin"
        task_id = client.request("sftp/upload/start",
                                 {"sessionId": session_id, "remotePath": target, "size": len(data)})["taskId"]
        send_chunks(client, task_id, data, 0, 24 * MIB)
        time.sleep(1.0)
        check("remote temp file exists while staging", bool(leftovers(client, session_id, work_dir)),
              str(leftovers(client, session_id, work_dir)))
        client.request("sftp/transfer/cancel", {"taskId": task_id, "reason": "smoke"}, timeout=30)
        time.sleep(2.0)
        left = leftovers(client, session_id, work_dir)
        check("remote temp file removed after cancel", not left, str(left))
        check("target never created", sh(client, session_id, f"test -e '{target}' && echo yes || echo no") == "no")

        perf.step("3. cancelled overwrite keeps the original")
        original = secrets.token_bytes(1024)
        target = f"{work_dir}/keep.bin"
        sh(client, session_id, f"head -c 0 /dev/null > '{target}'")
        perf.case_upload(client, session_id, target, original, hashlib.sha256(original).hexdigest())
        data = secrets.token_bytes(48 * MIB)
        task_id = client.request("sftp/upload/start", {"sessionId": session_id, "remotePath": target,
                                                      "size": len(data)})["taskId"]
        send_chunks(client, task_id, data, 0, 20 * MIB)
        client.request("sftp/transfer/cancel", {"taskId": task_id, "reason": "smoke"}, timeout=30)
        time.sleep(2.0)
        kept = sh(client, session_id, f"sha256sum '{target}'").split()[0]
        check("original content intact", kept == hashlib.sha256(original).hexdigest())
        check("no leftovers", not leftovers(client, session_id, work_dir),
              str(leftovers(client, session_id, work_dir)))

        perf.step("4. unwritable target fails during staging, not at the end")
        data = secrets.token_bytes(64 * MIB)
        client.events = []
        task_id = client.request("sftp/upload/start", {
            "sessionId": session_id, "remotePath": "/proc/dbx-early.bin", "size": len(data)})["taskId"]
        stopped_at = send_chunks(client, task_id, data, 0, len(data), stop_on_error=True)
        check("error surfaced before the last chunk", stopped_at < len(data) - CHUNK,
              f"stopped at {stopped_at} of {len(data)}")
        client.request("sftp/transfer/cancel", {"taskId": task_id, "reason": "smoke"}, timeout=30)

        perf.step("5. session close while staging cleans up")
        data = secrets.token_bytes(64 * MIB)
        target = f"{work_dir}/close.bin"
        client.events = []
        task_id = client.request("sftp/upload/start", {
            "sessionId": session_id, "remotePath": target, "size": len(data)})["taskId"]
        send_chunks(client, task_id, data, 0, 16 * MIB)
        sid, session_id = session_id, ""
        client.request("ssh/session/close", {"sessionId": sid}, timeout=30)
        time.sleep(1.0)
        session_id = client.request("ssh/session/open", {
            "connectionId": "early-conn", "workbenchId": "early2", "cols": 120, "rows": 30},
            timeout=60, on_event=perf.auto_accept_challenge)["sessionId"]
        time.sleep(1.5)
        left = leftovers(client, session_id, work_dir)
        check("remote temp file removed after session close", not left, str(left))
    finally:
        if session_id:
            try:
                sh(client, session_id, f"rm -rf '{work_dir}'")
            except Exception:
                pass
        client.close()
        shutil.rmtree(data_dir, ignore_errors=True)

    if failures:
        print(f"\nFAILED: {', '.join(failures)}")
        sys.exit(1)
    print("\nall early-push failure-path checks passed")


if __name__ == "__main__":
    main()
