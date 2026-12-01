#!/usr/bin/env python3
"""Focused SFTP throughput bench: plain upload (spool + network leg) and plain
download only, so each number is attributable to one code path.

Reuses the connection/driver helpers of perf_baseline_test.py. Point it at a
real sshd (default 127.0.0.1:2222) or at scripts/latency_proxy.py to emulate
a long fat pipe:

    python3 scripts/latency_proxy.py --listen 2223 --delay-ms 25 &
    DBX_PLUGIN_SIDECAR=backend/target/release/dbx-plugin-ssh \
        python3 scripts/sftp_throughput_bench.py --port 2223 --mb 50

Prints one machine-greppable `BENCH ...` line per phase.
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


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--binary", default=None)
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=2222)
    parser.add_argument("--user", default="sshuser")
    parser.add_argument("--password", default="DbxTest2026")
    parser.add_argument("--key", default=None, help="private key path: use key auth instead of the password")
    parser.add_argument("--remote-dir", default=None, help="remote scratch dir (default: the session's cwd)")
    parser.add_argument("--mb", type=int, default=50)
    parser.add_argument("--skip-download", action="store_true")
    parser.add_argument("--ipc-mbps", type=float, default=0.0,
                        help="pace the spool leg to this MB/s (emulates a slower host IPC)")
    parser.add_argument("--extra-bytes", type=int, default=0,
                        help="append this many bytes so the size is not a segment multiple")
    parser.add_argument("--pref", action="append", default=[], metavar="KEY=VALUE",
                        help="extra local/preferences/set entry (integers parsed), repeatable")
    args = parser.parse_args()

    data_dir = tempfile.mkdtemp(prefix="dbx-bench-data-")
    client = SidecarClient.start(binary=args.binary, timeout=30, data_dir=data_dir)
    connection_id = "bench-connection"
    session_id = ""
    remote_path = ""
    try:
        client.initialize()
        connection = {"id": connection_id, "name": "bench", "db_type": "ssh",
                      "host": args.host, "port": args.port, "username": args.user}
        if args.key:
            connection["external_config"] = {"authentication": "private-key", "private_key_path": args.key}
        else:
            connection.update({"password": args.password, "external_config": {"authentication": "password"}})
        client.request("connection/connect", lifecycle_params(connection), on_event=perf.auto_accept_challenge)
        session = client.request("ssh/session/open",
                                 {"connectionId": connection_id, "workbenchId": "bench",
                                  "cols": 120, "rows": 30}, timeout=60,
                                 on_event=perf.auto_accept_challenge)
        session_id = session["sessionId"]
        # Pin the plain lane: above the auto-compress threshold the sidecar
        # would otherwise stage a gzip copy and the number would be a mix.
        prefs: dict = {"transfer_compress_mode": "off"}
        for item in args.pref:
            key, _, value = item.partition("=")
            prefs[key] = int(value) if value.lstrip("-").isdigit() else value
        client.request("local/preferences/set", prefs)
        home = args.remote_dir or (client.request("ssh/exec", {"sessionId": session_id, "command": "echo $HOME"},
                                                   timeout=30).get("output") or "").strip() or "/config"
        remote_path = f"{home}/.dbx-bench-{secrets.token_hex(4)}.bin"
        data = secrets.token_bytes(args.mb * 1024 * 1024 + args.extra_bytes)
        digest = hashlib.sha256(data).hexdigest()

        perf.SPOOL_PACE_MB_S = args.ipc_mbps
        wall_started = time.monotonic()
        spool_s, network_s = perf.case_upload(client, session_id, remote_path, data, digest)
        print(f"BENCH upload_spool mb={args.mb} seconds={spool_s:.2f} mb_s={perf.mb_s(len(data), spool_s):.1f}")
        print(f"BENCH upload_network mb={args.mb} seconds={network_s:.2f} mb_s={perf.mb_s(len(data), network_s):.1f}")
        print(f"BENCH upload_total mb={args.mb} seconds={spool_s + network_s:.2f} "
              f"mb_s={perf.mb_s(len(data), spool_s + network_s):.1f}")
        if not args.skip_download:
            started = time.monotonic()
            download_s = perf.case_download(client, session_id, remote_path, len(data), digest)
            print(f"BENCH download mb={args.mb} seconds={download_s:.2f} mb_s={perf.mb_s(len(data), download_s):.1f}"
                  f" wall={time.monotonic() - started:.2f}")
    finally:
        if session_id:
            for method, params in (
                ("sftp/delete", {"sessionId": session_id, "path": remote_path}),
                ("ssh/session/close", {"sessionId": session_id}),
                ("connection/disconnect", {"connection": {"id": connection_id}}),
            ):
                try:
                    client.request(method, params, timeout=30)
                except Exception:
                    pass
        client.close()
        shutil.rmtree(data_dir, ignore_errors=True)


if __name__ == "__main__":
    main()
