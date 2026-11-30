#!/usr/bin/env python3
"""sftp/list symlink probing: correctness across probe batches.

The listing probes every symlink with a STAT to learn what it points at
(issue #330). Those probes are sent in concurrent batches of 64; this pins
that batching keeps each result attached to the right entry: file links,
directory links, a broken link (no target kind) and a mix spread over more
than one batch. For the speed side, point it at a delayed proxy and pass
--time (scripts/latency_proxy.py).

Usage:
    DBX_PLUGIN_SIDECAR=backend/target/release/dbx-plugin-ssh \
        python3 scripts/smoke_list_symlinks.py [--port 2222] [--time]
"""

from __future__ import annotations

import argparse
import secrets
import shutil
import sys
import tempfile
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))
import perf_baseline_test as perf
from sidecar_client import SidecarClient, lifecycle_params

LINKS = 150  # > 2 batches of 64


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--binary", default=None)
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=2222)
    parser.add_argument("--user", default="sshuser")
    parser.add_argument("--password", default="DbxTest2026")
    parser.add_argument("--time", action="store_true", help="print how long the link listing took")
    parser.add_argument("--encoding", choices=["auto", "latin-1"], default="auto",
                        help="file name encoding preference (latin-1 lists through the raw client)")
    args = parser.parse_args()

    data_dir = tempfile.mkdtemp(prefix="dbx-symlink-data-")
    client = SidecarClient.start(binary=args.binary, timeout=120, data_dir=data_dir)
    failures: list[str] = []
    session_id = ""
    base = ""
    try:
        client.initialize()
        client.request("connection/connect", lifecycle_params({
            "id": "sym-conn", "name": "sym", "db_type": "ssh", "host": args.host, "port": args.port,
            "username": args.user, "password": args.password,
            "external_config": {"authentication": "password"}}))
        session_id = client.request("ssh/session/open", {
            "connectionId": "sym-conn", "workbenchId": "sym", "cols": 120, "rows": 30},
            timeout=60, on_event=perf.auto_accept_challenge)["sessionId"]
        client.request("local/preferences/set", {"sftp_name_encoding": args.encoding})
        run = lambda command: client.request("ssh/exec", {"sessionId": session_id, "command": command}, timeout=60)
        home = (run("echo $HOME").get("output") or "").strip() or "/config"
        base = f"{home}/.dbx-sym-{secrets.token_hex(3)}"
        # Link i points at a directory when i % 3 == 0, a file when i % 3 == 1,
        # nowhere when i % 3 == 2: the expected kind depends on the index, so a
        # result attached to the wrong entry changes it.
        run(f"mkdir -p {base}/dir {base}/links && : > {base}/file && cd {base}/links && "
            f"for i in $(seq 0 {LINKS - 1}); do case $((i % 3)) in "
            f"0) ln -s ../dir l$i;; 1) ln -s ../file l$i;; 2) ln -s ../missing-$i l$i;; esac; done")
        started = time.monotonic()
        entries = client.request("sftp/list", {"sessionId": session_id, "path": f"{base}/links"},
                                 timeout=120)["entries"]
        elapsed = time.monotonic() - started
        if args.time:
            print(f"LISTING {len(entries)} links took {elapsed * 1000:.0f} ms")
        by_name = {entry["name"]: entry for entry in entries}
        expected = {0: "directory", 1: "file", 2: None}
        wrong = []
        for i in range(LINKS):
            entry = by_name.get(f"l{i}")
            got = entry.get("targetKind") if entry else "<missing>"
            if entry is None or entry["kind"] != "symlink" or got != expected[i % 3]:
                wrong.append((i, got))
        ok = len(entries) == LINKS and not wrong
        print(f"    {'PASS' if ok else 'FAIL'} [{args.encoding}] {LINKS} links across batches keep their own target kind"
              + (f" — first mismatches {wrong[:3]}, {len(entries)} entries" if not ok else ""))
        if not ok:
            failures.append("target kinds")
    finally:
        if session_id and base:
            try:
                client.request("ssh/exec", {"sessionId": session_id, "command": f"rm -rf {base}"}, timeout=30)
            except Exception:
                pass
        client.close()
        shutil.rmtree(data_dir, ignore_errors=True)
    if failures:
        print(f"\nFAILED: {', '.join(failures)}")
        sys.exit(1)
    print("\nsymlink listing check passed")


if __name__ == "__main__":
    main()
