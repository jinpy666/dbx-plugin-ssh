#!/usr/bin/env python3
"""How long does a flooded terminal keep printing after Ctrl-C?

Floods the PTY with `yes`, sends Ctrl-C and an `echo` marker, and measures how
long the marker takes to show up. Everything queued ahead of it (bounded by the
SSH channel window) must drain through the link first, so the delay is about
window / bandwidth. Use with a bandwidth-capped proxy:

    python3 scripts/latency_proxy.py --listen 2226 --delay-ms 10 --rate-mbps 2 &
    DBX_PLUGIN_SIDECAR=... python3 scripts/terminal_flood_drain.py --port 2226

Prints `FLOOD drain_seconds=<n> bytes_after_ctrl_c=<n>`.
"""

from __future__ import annotations

import argparse
import shutil
import struct
import sys
import tempfile
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))
import perf_baseline_test as perf
from sidecar_client import SidecarClient, SidecarError, lifecycle_params


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--binary", default=None)
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=2222)
    parser.add_argument("--user", default="sshuser")
    parser.add_argument("--password", default="DbxTest2026")
    parser.add_argument("--flood-seconds", type=float, default=6.0)
    args = parser.parse_args()

    data_dir = tempfile.mkdtemp(prefix="dbx-flood-data-")
    client = SidecarClient.start(binary=args.binary, timeout=30, data_dir=data_dir)
    try:
        client.initialize()
        client.request("connection/connect", lifecycle_params({
            "id": "flood-conn", "name": "flood", "db_type": "ssh", "host": args.host,
            "port": args.port, "username": args.user, "password": args.password,
            "external_config": {"authentication": "password"}}))
        session_id = client.request("ssh/session/open", {
            "connectionId": "flood-conn", "workbenchId": "flood", "cols": 120, "rows": 30},
            timeout=60, on_event=perf.auto_accept_challenge)["sessionId"]
        if not perf.wait_for_terminal_ready(client, session_id):
            raise AssertionError("terminal never became ready")
        channel = f"ssh/terminal/out/{session_id}"
        sequence = 1

        def send(text: bytes) -> None:
            nonlocal sequence
            client.send_binary(f"ssh/terminal/in/{session_id}", struct.pack(">Q", sequence) + text)
            sequence += 1

        def pump_for(seconds: float) -> bytes:
            collected = b""
            end = time.monotonic() + seconds
            while time.monotonic() < end:
                try:
                    client.timeout = 0.2
                    client._pump(None)
                except SidecarError:
                    pass
                finally:
                    client.timeout = 30.0
                for _, data in perf.pop_binary(client, channel):
                    collected += data[1:] if data else b""
            return collected

        send(b"yes\r")
        pump_for(args.flood_seconds)
        interrupted = time.monotonic()
        send(b"\x03")
        send(b"echo DBX''MARK\r")
        received = 0
        found_at = None
        tail = b""
        while found_at is None and time.monotonic() - interrupted < 120:
            chunk = pump_for(0.2)
            received += len(chunk)
            tail = (tail + chunk)[-64:]
            if b"DBXMARK" in tail:
                found_at = time.monotonic()
        if found_at is None:
            raise AssertionError("marker never arrived")
        print(f"FLOOD drain_seconds={found_at - interrupted:.2f} bytes_after_ctrl_c={received}")
    finally:
        client.close()
        shutil.rmtree(data_dir, ignore_errors=True)


if __name__ == "__main__":
    main()
