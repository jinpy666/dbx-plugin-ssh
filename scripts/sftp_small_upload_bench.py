#!/usr/bin/env python3
"""Small-file upload bench with SHA-256 verification (one-off local sshd).

Measures the per-file cost of the sidecar's upload pipeline (sftp/upload/start
-> binary chunks -> sftp/upload/finish -> terminal progress event) and checks
every landed byte with SHA-256. Reported `rtts` = serial per-file latency
divided by the link RTT (`--rtt-ms`), i.e. how many network round trips one
upload really costs end to end.

    ssh-keygen -q -t ed25519 -N '' -f /tmp/upload-small-sshd/clientkey   # one-off, localhost only
    python3 scripts/latency_proxy.py --listen 2442 --target-port 2441 --delay-ms 25 &
    DBX_PLUGIN_SIDECAR=.target/release/dbx-plugin-ssh \
        python3 scripts/sftp_small_upload_bench.py --port 2442 --rtt-ms 50 \
            --key /tmp/upload-small-sshd/clientkey --remote-root /tmp/upload-small-remote

Prints one `BENCH ...` line per phase. Key auth only, localhost only.
"""

from __future__ import annotations

import argparse
import hashlib
import os
import shutil
import struct
import sys
import tempfile
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))
import perf_baseline_test as perf
from sidecar_client import SidecarClient, lifecycle_params
from sftp_tree_bench import wait_terminal

UPLOAD_CHUNK = 256 * 1024


def payload_for(index: int, size: int) -> bytes:
    seed = hashlib.sha256(f"small-upload-{index}".encode()).digest()
    return (seed * (size // len(seed) + 1))[:size]


def wait_acks(client: SidecarClient, task_id: str, total: int) -> None:
    """Chunk handling is asynchronous in the sidecar: finish only after every chunk is acked."""
    if total == 0:
        return
    deadline = time.monotonic() + 60
    while True:
        acked = [e["params"].get("nextOffset", 0) for e in client.events
                 if e.get("method") == "sftp/upload/ack" and e.get("params", {}).get("taskId") == task_id]
        if acked and max(acked) >= total:
            break
        if time.monotonic() > deadline:
            raise AssertionError(f"upload {task_id}: chunk acks timed out")
        try:
            client.timeout = 1.0
            client._pump(None)
        except Exception:
            pass
        finally:
            client.timeout = 30.0
    client.events = [e for e in client.events
                     if not (e.get("method") == "sftp/upload/ack" and e.get("params", {}).get("taskId") == task_id)]


def start_upload(client: SidecarClient, session_id: str, remote_path: str, data: bytes) -> str:
    info = client.request("sftp/upload/start",
                          {"sessionId": session_id, "remotePath": remote_path, "size": len(data)}, timeout=60)
    task_id = info["taskId"]
    chunk = int(info.get("chunkSize") or UPLOAD_CHUNK)
    offset = 0
    while offset < len(data):
        piece = data[offset:offset + chunk]
        client.send_binary(f"sftp/upload/{task_id}", struct.pack(">Q", offset) + piece)
        offset += len(piece)
    wait_acks(client, task_id, offset)
    client.request("sftp/upload/finish", {"taskId": task_id}, timeout=120)
    return task_id


def upload_many(client: SidecarClient, session_id: str, items: list[tuple[str, bytes]], concurrency: int) -> None:
    """Keeps `concurrency` uploads in flight, like the workbench's batch queue."""
    in_flight: set[str] = set()
    index = 0
    seen = 0
    deadline = time.monotonic() + 900
    while index < len(items) or in_flight:
        while index < len(items) and len(in_flight) < concurrency:
            path, data = items[index]
            in_flight.add(start_upload(client, session_id, path, data))
            index += 1
        events = client.events
        for event in events[seen:]:
            params = event.get("params", {})
            if (event.get("method") == "sftp/transfer/progress" and params.get("taskId") in in_flight
                    and params.get("status") in ("completed", "failed", "cancelled")):
                if params.get("status") != "completed":
                    raise AssertionError(f"upload {params.get('taskId')} ended {params.get('status')}: {params}")
                in_flight.discard(params["taskId"])
        seen = len(events)
        if index >= len(items) or len(in_flight) >= concurrency:
            if time.monotonic() > deadline:
                raise AssertionError("upload phase timed out")
            try:
                client.timeout = 2.0
                client._pump(None)
            except Exception:
                pass
            finally:
                client.timeout = 30.0


def verify(dest: Path, items: list[tuple[str, bytes]], sftp_root: str, remote_root: str) -> bool:
    ok = True
    time.sleep(0.4)  # un-awaited backup REMOVEs and lane closes settle
    for path, data in items:
        local = Path(path.replace(sftp_root, remote_root, 1))
        if not local.is_file() or hashlib.sha256(local.read_bytes()).digest() != hashlib.sha256(data).digest():
            print(f"MISMATCH {local}")
            ok = False
    leftovers = [p.name for p in dest.glob(".dbx-upload-*")]
    if leftovers:
        print(f"LEFTOVER staging files: {leftovers[:5]}")
        ok = False
    return ok


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--binary", default=None)
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=2442)
    parser.add_argument("--user", default=os.environ.get("USER", "root"))
    parser.add_argument("--key", required=True)
    parser.add_argument("--remote-root", default="/tmp/upload-small-remote")
    parser.add_argument("--sftp-root", default=None)
    parser.add_argument("--rtt-ms", type=float, default=50.0, help="link RTT (2 x proxy delay)")
    parser.add_argument("--sizes", default="0,1024,65536,1048576", help="serial phase file sizes (bytes)")
    parser.add_argument("--serial-reps", type=int, default=6)
    parser.add_argument("--batch-files", type=int, default=120)
    parser.add_argument("--batch-size", type=int, default=4096)
    parser.add_argument("--concurrency", default="3,8", help="batch phase concurrencies")
    parser.add_argument("--overwrite", action="store_true", help="also run the overwrite (existing target) case")
    parser.add_argument("--phase", action="append", choices=["serial", "batch"])
    parser.add_argument("--pref", action="append", default=[], metavar="KEY=VALUE")
    args = parser.parse_args()
    phases = args.phase or ["serial", "batch"]

    data_dir = tempfile.mkdtemp(prefix="dbx-small-bench-data-")
    client = SidecarClient.start(binary=args.binary, timeout=30, data_dir=data_dir)
    connection_id = "small-bench"
    session_id = ""
    remote_root = args.remote_root
    sftp_root = args.sftp_root or remote_root
    dest = Path(remote_root) / "dst"
    all_ok = True
    try:
        client.initialize()
        for item in args.pref:
            key, _, value = item.partition("=")
            client.request("local/preferences/set", {key: int(value) if value.lstrip("-").isdigit() else value})
        client.request("connection/connect", lifecycle_params({
            "id": connection_id, "name": "bench", "db_type": "ssh", "host": args.host, "port": args.port,
            "username": args.user,
            "external_config": {"authentication": "private-key", "private_key_path": args.key},
        }), on_event=perf.auto_accept_challenge)
        session = client.request("ssh/session/open", {"connectionId": connection_id, "workbenchId": "bench"},
                                 timeout=60, on_event=perf.auto_accept_challenge)
        session_id = session["sessionId"]
        shutil.rmtree(dest, ignore_errors=True)
        client.request("sftp/createDirectory", {"sessionId": session_id, "path": f"{sftp_root}/dst"}, timeout=30)
        # warm-up: connection-level lazy work (gunzip probe etc.) must not pollute the per-file numbers
        for warm in range(2):
            start_upload(client, session_id, f"{sftp_root}/dst/warm{warm}.dat", b"warm")
            time.sleep(0.5 + args.rtt_ms / 250)

        if "serial" in phases:
            for size in [int(s) for s in args.sizes.split(",") if s != ""]:
                for mode in (["fresh", "overwrite"] if args.overwrite else ["fresh"]):
                    samples: list[float] = []
                    items: list[tuple[str, bytes]] = []
                    for rep in range(args.serial_reps):
                        data = payload_for(rep, size)
                        path = f"{sftp_root}/dst/s{size}-{mode}-{rep}.dat"
                        if mode == "overwrite":
                            Path(path.replace(sftp_root, remote_root, 1)).write_bytes(b"old-content")
                            os.chmod(path.replace(sftp_root, remote_root, 1), 0o640)
                        started = time.monotonic()
                        task_id = start_upload(client, session_id, path, data)
                        final = wait_terminal(client, task_id)
                        samples.append(time.monotonic() - started)
                        if final.get("status") != "completed":
                            raise AssertionError(f"upload ended {final}")
                        items.append((path, data))
                    ok = verify(dest, items, sftp_root, remote_root)
                    all_ok &= ok
                    median = sorted(samples)[len(samples) // 2]
                    print(f"BENCH serial mode={mode} bytes={size} reps={args.serial_reps} "
                          f"median_ms={median * 1000:.0f} min_ms={min(samples) * 1000:.0f} "
                          f"rtts={median * 1000 / args.rtt_ms:.1f} verified={ok}")

        if "batch" in phases:
            for concurrency in [int(c) for c in args.concurrency.split(",") if c != ""]:
                shutil.rmtree(dest, ignore_errors=True)
                client.request("sftp/createDirectory", {"sessionId": session_id, "path": f"{sftp_root}/dst"}, timeout=30)
                items = [(f"{sftp_root}/dst/b{index:05d}.dat", payload_for(index, args.batch_size))
                         for index in range(args.batch_files)]
                started = time.monotonic()
                upload_many(client, session_id, items, concurrency)
                seconds = time.monotonic() - started
                ok = verify(dest, items, sftp_root, remote_root)
                all_ok &= ok
                print(f"BENCH batch concurrency={concurrency} files={args.batch_files} bytes_each={args.batch_size} "
                      f"seconds={seconds:.2f} files_s={args.batch_files / seconds:.1f} verified={ok}")
        shutil.rmtree(dest, ignore_errors=True)
    finally:
        if session_id:
            for method, params in (("ssh/session/close", {"sessionId": session_id}),
                                   ("connection/disconnect", {"connection": {"id": connection_id}})):
                try:
                    client.request(method, params, timeout=30)
                except Exception:
                    pass
        client.close()
        shutil.rmtree(data_dir, ignore_errors=True)
    if not all_ok:
        sys.exit(1)


if __name__ == "__main__":
    main()
