#!/usr/bin/env python3
"""Autonomous downloads (`autonomous: true` + `saveToLocal`): behaviour smoke.

With a local sink the sidecar runs the chunk loop itself: the workbench never
calls `sftp/download/next`, no binary frame crosses the bridge, the sidecar
finalizes (rename into place + ledger) and reports through a terminal
`sftp/transfer/progress` event. This pins, against the real SSH test container
(127.0.0.1:2222, user `sshuser`):

  1. completion: file lands byte-exact, one `completed` event with `localPath`,
     zero `sftp/download/<task>` binary frames, zero `next` calls needed;
  2. pause holds progress still and resume continues it;
  3. cancel mid-stream removes the partial file and emits `cancelled`;
  4. a remote file truncated mid-download ends in a `failed` event, not a hang;
  5. the chunk-driven path (`autonomous` absent) still sends binary frames.

Usage:
    DBX_PLUGIN_SIDECAR=backend/target/release/dbx-plugin-ssh \
        python3 scripts/smoke_autonomous_download.py [--port 2222] [--rate-mbps 8]
    (--rate-mbps needs scripts/latency_proxy.py in front of the container so a
    96 MiB download takes long enough to pause and cancel.)
"""

from __future__ import annotations

import argparse
import hashlib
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


def drain_events(client: SidecarClient, seconds: float = 0.5) -> list[dict]:
    """Collects events for a short window without issuing any request."""
    seen: list[dict] = []
    end = time.monotonic() + seconds
    while time.monotonic() < end:
        try:
            client.timeout = 0.2
            client._pump(None)
        except Exception:
            pass
        finally:
            client.timeout = 30.0
    seen, client.events = client.events, []
    return seen


def wait_terminal(client: SidecarClient, task_id: str, timeout: float = 120.0) -> dict:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        for event in client.events:
            params = event.get("params", {})
            if (event.get("method") == "sftp/transfer/progress"
                    and params.get("taskId") == task_id
                    and params.get("status") in ("completed", "failed", "cancelled")):
                return params
        try:
            client.timeout = 2.0
            client._pump(None)
        except Exception:
            pass
        finally:
            client.timeout = 30.0
    raise AssertionError(f"no terminal event for {task_id}")


def binary_frames_for(client: SidecarClient, task_id: str) -> int:
    return len([1 for channel, _ in client.binary_frames if channel == f"sftp/download/{task_id}"])


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--binary", default=None)
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=2222)
    parser.add_argument("--user", default="sshuser")
    parser.add_argument("--password", default="DbxTest2026")
    parser.add_argument("--rate-mbps", type=float, default=0.0,
                        help="link bandwidth in MB/s when a rate-capped proxy is in front")
    args = parser.parse_args()

    data_dir = tempfile.mkdtemp(prefix="dbx-auto-data-")
    download_dir = tempfile.mkdtemp(prefix="dbx-auto-downloads-")
    client = SidecarClient.start(binary=args.binary, timeout=30, data_dir=data_dir)
    session_id = ""
    remote = ""
    failures: list[str] = []

    def check(name: str, ok: bool, detail: str = "") -> None:
        print(f"    {'PASS' if ok else 'FAIL'} {name}{(' — ' + detail) if detail else ''}")
        if not ok:
            failures.append(name)

    try:
        client.initialize()
        client.request("connection/connect", lifecycle_params({
            "id": "auto-conn", "name": "auto", "db_type": "ssh", "host": args.host, "port": args.port,
            "username": args.user, "password": args.password,
            "external_config": {"authentication": "password"}}))
        session_id = client.request("ssh/session/open", {
            "connectionId": "auto-conn", "workbenchId": "auto", "cols": 120, "rows": 30},
            timeout=60, on_event=perf.auto_accept_challenge)["sessionId"]
        client.request("local/preferences/set", {"transfer_compress_mode": "off"})
        home = (client.request("ssh/exec", {"sessionId": session_id, "command": "echo $HOME"},
                               timeout=30).get("output") or "").strip() or "/config"
        remote = f"{home}/.dbx-auto-{secrets.token_hex(4)}.bin"
        # 96 MiB so that even an 8 MB/s link takes ~12 s: room to pause/cancel.
        # (A failure must leave nothing behind: the plain path deletes the sink
        # .part like a cancel does.)
        data = secrets.token_bytes(96 * MIB + 4321)
        digest = hashlib.sha256(data).hexdigest()
        perf.case_upload(client, session_id, remote, data, digest)

        perf.step("1. autonomous completion")
        client.events, client.binary_frames = [], []
        target_dir = Path(download_dir) / "plain"
        target_dir.mkdir()
        started = time.monotonic()
        info = client.request("sftp/download/start", {
            "sessionId": session_id, "remotePath": remote, "saveToLocal": True,
            "downloadDir": str(target_dir), "autonomous": True}, timeout=60)
        check("start reports autonomous", info.get("autonomous") is True, str(info.get("autonomous")))
        terminal = wait_terminal(client, info["taskId"])
        elapsed = time.monotonic() - started
        landed = [p for p in target_dir.iterdir()]
        ok = (terminal.get("status") == "completed" and len(landed) == 1
              and landed and hashlib.sha256(landed[0].read_bytes()).hexdigest() == digest)
        check("completed event, file landed byte-exact", ok,
              f"status={terminal.get('status')} files={[p.name for p in landed]} in {elapsed:.1f}s")
        check("event carries localPath", terminal.get("localPath") == (str(landed[0]) if landed else None),
              str(terminal.get("localPath")))
        check("no binary frame crossed the bridge", binary_frames_for(client, info["taskId"]) == 0,
              f"{binary_frames_for(client, info['taskId'])} frames")
        running = [e for e in client.events
                   if e.get("method") == "sftp/transfer/progress"
                   and e["params"].get("taskId") == info["taskId"]
                   and e["params"].get("status") == "running"]
        check("progress events were emitted", len(running) >= 1, f"{len(running)} running events")

        if args.rate_mbps <= 0:
            perf.step("2-4. skipped (pass --rate-mbps with a rate-capped proxy to run them)")
        else:
            # ~70 MB at the capped rate: seconds of room to pause and to cancel.
            long_size = int(args.rate_mbps * 7_000_000)
            long_data = secrets.token_bytes(long_size)
            long_remote = f"{home}/.dbx-auto-{secrets.token_hex(4)}.bin"
            perf.case_upload(client, session_id, long_remote, long_data, hashlib.sha256(long_data).hexdigest())

            perf.step("2. pause holds, resume continues")
            client.events, client.binary_frames = [], []
            target_dir = Path(download_dir) / "paused"
            target_dir.mkdir()
            task = client.request("sftp/download/start", {
                "sessionId": session_id, "remotePath": long_remote, "saveToLocal": True,
                "downloadDir": str(target_dir), "autonomous": True}, timeout=60)["taskId"]

            high_water = [0]

            def transferred() -> int:
                events = drain_events(client, 0.3)
                for event in events:
                    if (event.get("method") == "sftp/transfer/progress"
                            and event["params"].get("taskId") == task):
                        high_water[0] = max(high_water[0], int(event["params"].get("transferred", 0)))
                return high_water[0]

            time.sleep(2.0)
            client.request("sftp/transfer/pause", {"taskId": task, "paused": True}, timeout=30)
            time.sleep(0.6)  # let one in-flight chunk settle
            before = transferred()
            time.sleep(2.5)
            after = transferred()
            # The link alone would move ~20 MB in 2.5 s; in-flight chunks at
            # most one lane segment's worth.
            check("paused download stops advancing", before > 0 and after - before < 8 * MIB,
                  f"transferred {before} -> {after} while paused")
            check("still registered while paused", client.request(
                "sftp/transfer/status", {"taskId": task}, timeout=30).get("status") == "running")
            client.request("sftp/transfer/pause", {"taskId": task, "paused": False}, timeout=30)
            terminal = wait_terminal(client, task, timeout=120)
            landed = list(target_dir.iterdir())
            check("resumed download completes byte-exact",
                  terminal.get("status") == "completed" and len(landed) == 1
                  and hashlib.sha256(landed[0].read_bytes()).hexdigest() == hashlib.sha256(long_data).hexdigest())

            perf.step("3. cancel mid-stream cleans up")
            client.events, client.binary_frames = [], []
            target_dir = Path(download_dir) / "cancelled"
            target_dir.mkdir()
            task = client.request("sftp/download/start", {
                "sessionId": session_id, "remotePath": long_remote, "saveToLocal": True,
                "downloadDir": str(target_dir), "autonomous": True}, timeout=60)["taskId"]
            time.sleep(2.0)
            client.request("sftp/transfer/cancel", {"taskId": task, "reason": "smoke"}, timeout=30)
            terminal = wait_terminal(client, task, timeout=30)
            client.events = []
            time.sleep(1.5)
            drain_events(client, 0.5)
            late = [e for e in client.events if e.get("method") == "sftp/transfer/progress"
                    and e["params"].get("taskId") == task]
            check("cancel emits cancelled", terminal.get("status") == "cancelled", str(terminal.get("status")))
            check("partial file removed", not any(target_dir.iterdir()),
                  str([p.name for p in target_dir.iterdir()]))
            check("no progress after cancel", not late, f"{len(late)} late events")
            client.request("sftp/delete", {"sessionId": session_id, "path": long_remote}, timeout=30)

        perf.step("4. remote file truncated mid-download fails cleanly")
        client.events, client.binary_frames = [], []
        target_dir = Path(download_dir) / "truncated"
        target_dir.mkdir()
        trunc_remote = f"{home}/.dbx-auto-{secrets.token_hex(4)}.bin"
        perf.case_upload(client, session_id, trunc_remote, data, digest)
        task = client.request("sftp/download/start", {
            "sessionId": session_id, "remotePath": trunc_remote, "saveToLocal": True,
            "downloadDir": str(target_dir), "autonomous": True}, timeout=60)["taskId"]
        # The plain task reads at local-disk speed; pause first so the truncation
        # lands before the loop gets far, then let it run into the shortened file.
        client.request("sftp/transfer/pause", {"taskId": task, "paused": True}, timeout=30)
        time.sleep(0.5)
        client.request("ssh/exec", {"sessionId": session_id, "command": f"truncate -s 4096 '{trunc_remote}'"}, timeout=30)
        client.request("sftp/transfer/pause", {"taskId": task, "paused": False}, timeout=30)
        started = time.monotonic()
        terminal = wait_terminal(client, task, timeout=60)
        check("truncation ends in a failed event within seconds",
              terminal.get("status") == "failed" and time.monotonic() - started < 30,
              f"status={terminal.get('status')} error={str(terminal.get('error'))[:70]}")
        # The failure path already tore the task down (assets + ledger).
        check("failed download left no partial file", not any(target_dir.iterdir()),
              str([p.name for p in target_dir.iterdir()]))

        perf.step("5. chunk-driven path unchanged")
        client.events, client.binary_frames = [], []
        client.events, client.binary_frames = [], []
        task = client.request("sftp/download/start", {"sessionId": session_id, "remotePath": remote},
                              timeout=60)
        check("browser-mode start stays chunk-driven", task.get("autonomous") is False, str(task.get("autonomous")))
        got = bytearray()
        offset = 0
        while True:
            result = client.request("sftp/download/next", {"taskId": task["taskId"], "offset": offset}, timeout=60)
            frames = perf.pop_binary(client, f"sftp/download/{task['taskId']}")
            chunk = frames[-1][1][8:]
            got += chunk
            offset += len(chunk)
            if result.get("eof"):
                break
        client.request("sftp/download/finish", {"taskId": task["taskId"]}, timeout=30)
        check("binary frames still flow on the chunk-driven path", hashlib.sha256(got).hexdigest() == digest)
    finally:
        if session_id:
            for path in (remote, locals().get("long_remote"), locals().get("trunc_remote")):
                if path:
                    try:
                        client.request("sftp/delete", {"sessionId": session_id, "path": path}, timeout=30)
                    except Exception:
                        pass
        client.close()
        shutil.rmtree(data_dir, ignore_errors=True)
        shutil.rmtree(download_dir, ignore_errors=True)

    if failures:
        print(f"\nFAILED: {', '.join(failures)}")
        sys.exit(1)
    print("\nall autonomous-download checks passed")


if __name__ == "__main__":
    main()
