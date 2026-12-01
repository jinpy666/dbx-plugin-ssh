#!/usr/bin/env python3
"""Parallel folder download smoke (autonomous plain trees, tree_parallel.rs).

Runs against a one-off local sshd (key auth, localhost only; see
sftp_tree_bench.py for the setup). The remote tree is created on the local
filesystem under --remote-root, which the server sees as --sftp-root.

Cases:
  1. mixed tree (empty files, empty dirs, unicode names, ~300 small files, a
     striped 20 MiB and a 9 MiB file) mirrors byte-for-byte;
  2. an unreadable file is summarised as failed while every other file lands;
  3. cancel mid-transfer leaves no local root behind;
  4. pause stops progress and resume finishes the tree.

Exit 0 = pass. Cases 3/4 need a slow link to be observable: point --port at
scripts/latency_proxy.py with --rate-mbps / --delay-ms in front of the sshd.
"""

from __future__ import annotations

import argparse
import os
import shutil
import sys
import tempfile
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))
import perf_baseline_test as perf
from sftp_tree_bench import build_tree, tree_digest, wait_terminal
from sidecar_client import SidecarClient, lifecycle_params


def make_mixed_tree(root: Path) -> None:
    build_tree(root, 300, 1500, 12)
    (root / "empty-dir").mkdir()
    (root / "d000" / "empty.dat").write_bytes(b"")
    (root / "d001" / "empty2.dat").write_bytes(b"")
    unicode_dir = root / "目录 with space"
    unicode_dir.mkdir()
    (unicode_dir / "文件 é.txt").write_bytes(b"unicode name payload\n" * 50)
    (root / "striped-20m.bin").write_bytes(os.urandom(20 * 1024 * 1024))
    (root / "d002" / "nine-mib.bin").write_bytes(os.urandom(9 * 1024 * 1024))


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--binary", default=None)
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=2431)
    parser.add_argument("--user", default=os.environ.get("USER", "root"))
    parser.add_argument("--key", required=True)
    parser.add_argument("--remote-root", default="/tmp/sftp-speed-remote")
    parser.add_argument("--sftp-root", default=None)
    parser.add_argument("--slow", action="store_true",
                        help="the port is behind a slow proxy: also run the cancel and pause cases")
    args = parser.parse_args()
    sftp_root = args.sftp_root or args.remote_root

    data_dir = tempfile.mkdtemp(prefix="dbx-tree-smoke-data-")
    dl_dir = tempfile.mkdtemp(prefix="dbx-tree-smoke-dl-")
    os.environ["DBX_SSH_DOWNLOAD_DIR"] = dl_dir
    client = SidecarClient.start(binary=args.binary, timeout=30, data_dir=data_dir)
    session_id = ""
    failures: list[str] = []
    src = Path(args.remote_root) / "smoke-tree"

    def check(name: str, ok: bool, detail: str = "") -> None:
        print(f"    {'PASS' if ok else 'FAIL'} {name}{(' - ' + detail) if detail else ''}")
        if not ok:
            failures.append(name)

    def start() -> dict:
        return client.request("sftp/download/tree/start",
                              {"sessionId": session_id, "remotePath": f"{sftp_root}/smoke-tree",
                               "saveToLocal": True, "autonomous": True}, timeout=120)

    try:
        client.initialize()
        client.request("local/preferences/set", {"transfer_compress_mode": "off"})
        client.request("connection/connect", lifecycle_params({
            "id": "tree-smoke", "name": "smoke", "db_type": "ssh", "host": args.host, "port": args.port,
            "username": args.user,
            "external_config": {"authentication": "private-key", "private_key_path": args.key},
        }), on_event=perf.auto_accept_challenge)
        session_id = client.request("ssh/session/open", {"connectionId": "tree-smoke", "workbenchId": "smoke"},
                                    timeout=60, on_event=perf.auto_accept_challenge)["sessionId"]

        print("==> mixed tree mirrors byte-for-byte")
        make_mixed_tree(src)
        want = tree_digest(src)
        info = start()
        final = wait_terminal(client, info["taskId"])
        local = Path(final.get("localPath") or "")
        check("completed", final.get("status") == "completed", str(final.get("status")))
        check("no failures", not final.get("failedCount"), str(final.get("failedFiles")))
        check("tree digest matches", local.is_dir() and tree_digest(local) == want)
        check("empty dir preserved", (local / "empty-dir").is_dir())
        check("empty file preserved", (local / "d000" / "empty.dat").is_file()
              and (local / "d000" / "empty.dat").stat().st_size == 0)
        check("no leftover .part files", not list(local.rglob("*.part")))
        shutil.rmtree(local, ignore_errors=True)

        print("==> unreadable file is summarised, others land")
        locked = src / "d003" / "locked.dat"
        locked.write_bytes(b"secret")
        locked.chmod(0)
        try:
            info = start()
            final = wait_terminal(client, info["taskId"])
            local = Path(final.get("localPath") or "")
            if os.access(locked, os.R_OK):
                print("    SKIP unreadable-file case (running as a user that can read mode 000)")
            else:
                check("one failure reported", final.get("failedCount") == 1, str(final.get("failedFiles")))
                check("other files intact", (local / "d000" / "f00000.dat").is_file()
                      and not (local / "d003" / "locked.dat").exists())
                check("no leftover .part files", not list(local.rglob("*.part")))
            shutil.rmtree(local, ignore_errors=True)
        finally:
            locked.chmod(0o644)
            locked.unlink()

        if args.slow:
            print("==> cancel mid-transfer removes the local root")
            info = start()
            time.sleep(1.5)
            client.request("sftp/transfer/cancel", {"taskId": info["taskId"], "reason": "user"}, timeout=30)
            time.sleep(1.0)
            check("no local tree left", not any(Path(dl_dir).iterdir()), str(list(Path(dl_dir).iterdir())))

            print("==> pause holds progress, resume completes")
            info = start()
            time.sleep(1.0)
            client.request("sftp/transfer/pause", {"taskId": info["taskId"], "paused": True}, timeout=30)
            time.sleep(1.0)
            first = client.request("sftp/transfer/status", {"taskId": info["taskId"]}, timeout=30)
            time.sleep(1.5)
            second = client.request("sftp/transfer/status", {"taskId": info["taskId"]}, timeout=30)
            # one in-flight window may still land after the pause request
            check("progress stops while paused",
                  int(second.get("transferred", 0)) - int(first.get("transferred", 0)) < 1024 * 1024,
                  f"{first.get('transferred')} -> {second.get('transferred')}")
            client.request("sftp/transfer/pause", {"taskId": info["taskId"], "paused": False}, timeout=30)
            final = wait_terminal(client, info["taskId"])
            local = Path(final.get("localPath") or "")
            check("resumed and completed", final.get("status") == "completed" and tree_digest(local) == want)
    finally:
        if session_id:
            for method, params in (("ssh/session/close", {"sessionId": session_id}),
                                   ("connection/disconnect", {"connection": {"id": "tree-smoke"}})):
                try:
                    client.request(method, params, timeout=30)
                except Exception:
                    pass
        client.close()
        shutil.rmtree(src, ignore_errors=True)
        shutil.rmtree(data_dir, ignore_errors=True)
        shutil.rmtree(dl_dir, ignore_errors=True)

    if failures:
        print(f"\nFAILED: {', '.join(failures)}")
        sys.exit(1)
    print("\nOK")


if __name__ == "__main__":
    main()
