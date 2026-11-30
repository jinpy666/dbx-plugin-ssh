#!/usr/bin/env python3
"""Lane budget: concurrent transfers must leave channels for ordinary work.

Every SSH connection gets a limited number of channels from the server
(`MaxSessions`, 10 by default on OpenSSH) and the terminal, the SFTP channel,
exec channels and all transfer lanes draw from it. Lanes take permits from a
per-connection budget, so several large transfers at once must not starve
`ssh/exec`. Against the real SSH test container (127.0.0.1:2222, `sshuser`):

  1. three autonomous downloads of a 150 MiB file run at the same time while
     `ssh/exec` is called a dozen times — every call must succeed;
  2. all three files land byte-exact;
  3. exec still works once they are done.

Usage:
    DBX_PLUGIN_SIDECAR=backend/target/release/dbx-plugin-ssh \
        python3 scripts/smoke_lane_budget.py [--port 2222]
"""

from __future__ import annotations

import argparse
import hashlib
import pathlib
import secrets
import shutil
import sys
import tempfile
import time

sys.path.insert(0, str(pathlib.Path(__file__).parent))
import perf_baseline_test as perf
from sidecar_client import SidecarClient, SidecarError, lifecycle_params

MIB = 1024 * 1024


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--binary", default=None)
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=2222)
    parser.add_argument("--user", default="sshuser")
    parser.add_argument("--password", default="DbxTest2026")
    parser.add_argument("--mb", type=int, default=150)
    args = parser.parse_args()

    data_dir = tempfile.mkdtemp(prefix="dbx-budget-data-")
    root = pathlib.Path(tempfile.mkdtemp(prefix="dbx-budget-files-"))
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
            "id": "budget-conn", "name": "budget", "db_type": "ssh", "host": args.host, "port": args.port,
            "username": args.user, "password": args.password,
            "external_config": {"authentication": "password"}}))
        session_id = client.request("ssh/session/open", {
            "connectionId": "budget-conn", "workbenchId": "budget", "cols": 120, "rows": 30},
            timeout=60, on_event=perf.auto_accept_challenge)["sessionId"]
        # Three downloads at once need the per-session depth raised from the default 3.
        client.request("local/preferences/set", {"transfer_compress_mode": "off", "transfer_max_active": 8})
        home = (client.request("ssh/exec", {"sessionId": session_id, "command": "echo $HOME"}, timeout=30).get("output") or "").strip()
        remote = f"{home}/.dbx-budget-{secrets.token_hex(4)}.bin"
        data = secrets.token_bytes(args.mb * MIB)
        digest = hashlib.sha256(data).hexdigest()
        perf.case_upload(client, session_id, remote, data, digest)

        print("==> three concurrent downloads")
        tasks = []
        for _ in range(3):
            target = root / secrets.token_hex(3)
            target.mkdir()
            task = client.request("sftp/download/start", {
                "sessionId": session_id, "remotePath": remote, "saveToLocal": True,
                "downloadDir": str(target), "autonomous": True}, timeout=60)["taskId"]
            tasks.append((task, target))
        # Give every download time to open its lanes before probing.
        time.sleep(1.5)
        ok = 0
        last_error = ""
        for _ in range(12):
            try:
                result = client.request("ssh/exec", {"sessionId": session_id, "command": "echo EXEC_OK"}, timeout=30)
                if "EXEC_OK" in (result.get("output") or ""):
                    ok += 1
                else:
                    last_error = "no marker in output"
            except SidecarError as error:
                last_error = str(error)[:120]
            time.sleep(0.1)
        check("exec works while three downloads run", ok == 12, f"{ok}/12 {last_error}")

        wanted = {task for task, _ in tasks}
        deadline = time.monotonic() + 180
        terminal: dict[str, str] = {}
        while len(terminal) < len(wanted) and time.monotonic() < deadline:
            try:
                client.timeout = 2.0
                client._pump(None)
            except SidecarError:
                pass
            finally:
                client.timeout = 30.0
            for event in client.events:
                params = event.get("params", {})
                if (event.get("method") == "sftp/transfer/progress" and params.get("taskId") in wanted
                        and params.get("status") in ("completed", "failed", "cancelled")):
                    terminal[params["taskId"]] = params["status"]
        exact = 0
        for task, target in tasks:
            files = list(target.iterdir())
            if len(files) == 1 and hashlib.sha256(files[0].read_bytes()).hexdigest() == digest:
                exact += 1
            elif terminal.get(task) != "completed":
                client.request("sftp/transfer/cancel", {"taskId": task, "reason": "smoke"}, timeout=30)
        check("all three downloads complete byte-exact", exact == 3 and all(s == "completed" for s in terminal.values()),
              f"{exact}/3 exact, states={sorted(terminal.values())}")
        after = client.request("ssh/exec", {"sessionId": session_id, "command": "echo EXEC_OK"}, timeout=30)
        check("exec works afterwards", "EXEC_OK" in (after.get("output") or ""))
    finally:
        if session_id and remote:
            try:
                client.request("sftp/delete", {"sessionId": session_id, "path": remote}, timeout=30)
            except Exception:
                pass
        client.close()
        shutil.rmtree(data_dir, ignore_errors=True)
        shutil.rmtree(root, ignore_errors=True)

    if failures:
        print(f"\nFAILED: {', '.join(failures)}")
        sys.exit(1)
    print("\nlane budget check passed")


if __name__ == "__main__":
    main()
