#!/usr/bin/env python3
"""Many-small-files / directory SFTP bench against a one-off local sshd.

Complements sftp_throughput_bench.py (single big file): this one measures the
paths where per-file round trips dominate -- folder download (tree/start) and
many-file upload through the RPC sequence the workbench uses (start -> binary
chunk -> finish) -- plus an optional big file inside the tree.

Key auth only (no passwords), localhost only. Typical use:

    # one-off sshd on 2431 with a temporary key (docs/PERF_SFTP_TRANSFER.zh-CN.md)
    python3 scripts/latency_proxy.py --listen 2432 --target-port 2431 --delay-ms 25 &
    DBX_PLUGIN_SIDECAR=.target/release/dbx-plugin-ssh \
        python3 scripts/sftp_tree_bench.py --port 2432 --key /tmp/sftp-speed-sshd/clientkey \
            --remote-root /tmp/sftp-speed-remote --files 2000

The remote side IS this machine (sshd on localhost), so the remote tree is
created directly on the local filesystem under --remote-root. Prints one
`BENCH ...` line per phase.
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

UPLOAD_CHUNK = 256 * 1024


def build_tree(root: Path, files: int, size: int, dirs: int) -> int:
    shutil.rmtree(root, ignore_errors=True)
    total = 0
    for index in range(files):
        directory = root / f"d{index % dirs:03d}"
        directory.mkdir(parents=True, exist_ok=True)
        payload = (f"file-{index}-".encode() * (size // 8 + 1))[:size]
        (directory / f"f{index:05d}.dat").write_bytes(payload)
        total += len(payload)
    return total


def tree_digest(root: Path) -> tuple[int, str]:
    digest = hashlib.sha256()
    count = 0
    for path in sorted(p for p in root.rglob("*") if p.is_file() and not p.name.startswith("._")):  # skip macOS AppleDouble files from remote tar
        digest.update(str(path.relative_to(root)).encode())
        digest.update(hashlib.sha256(path.read_bytes()).digest())
        count += 1
    return count, digest.hexdigest()


def wait_terminal(client: SidecarClient, task_id: str, limit: float = 900.0) -> dict:
    deadline = time.monotonic() + limit
    seen = 0
    while time.monotonic() < deadline:
        events = client.events
        for event in events[seen:]:
            params = event.get("params", {})
            if (event.get("method") == "sftp/transfer/progress" and params.get("taskId") == task_id
                    and params.get("status") in ("completed", "failed", "cancelled")):
                return params
        seen = len(events)
        try:
            client.timeout = 2.0
            client._pump(None)
        except Exception:
            pass
        finally:
            client.timeout = 30.0
    raise AssertionError(f"no terminal event for {task_id}")


def start_upload(client: SidecarClient, session_id: str, remote_path: str, data: bytes) -> str:
    """start + chunks + finish: all return quickly, the push runs in the sidecar."""
    info = client.request("sftp/upload/start",
                          {"sessionId": session_id, "remotePath": remote_path, "size": len(data)}, timeout=60)
    task_id = info["taskId"]
    chunk = int(info.get("chunkSize") or UPLOAD_CHUNK)
    offset = 0
    while offset < len(data):
        piece = data[offset:offset + chunk]
        client.send_binary(f"sftp/upload/{task_id}", struct.pack(">Q", offset) + piece)
        offset += len(piece)
    client.request("sftp/upload/finish", {"taskId": task_id}, timeout=120)
    return task_id


def upload_many(client: SidecarClient, session_id: str, remote_paths: list[str], data: bytes, concurrency: int) -> None:
    """Keeps `concurrency` uploads in flight, like the workbench's batch queue."""
    in_flight: set[str] = set()
    index = 0
    seen = 0
    deadline = time.monotonic() + 900
    while index < len(remote_paths) or in_flight:
        while index < len(remote_paths) and len(in_flight) < concurrency:
            in_flight.add(start_upload(client, session_id, remote_paths[index], data))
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
        if index >= len(remote_paths) or len(in_flight) >= concurrency:
            if time.monotonic() > deadline:
                raise AssertionError("upload phase timed out")
            try:
                client.timeout = 2.0
                client._pump(None)
            except Exception:
                pass
            finally:
                client.timeout = 30.0


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--binary", default=None)
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=2431)
    parser.add_argument("--user", default=os.environ.get("USER", "root"))
    parser.add_argument("--key", required=True, help="private key path (temporary test key)")
    parser.add_argument("--remote-root", default="/tmp/sftp-speed-remote")
    parser.add_argument("--sftp-root", default=None,
                        help="how the server sees --remote-root (e.g. /bench for a bind-mounted container)")
    parser.add_argument("--files", type=int, default=2000)
    parser.add_argument("--size", type=int, default=4096, help="bytes per small file")
    parser.add_argument("--dirs", type=int, default=20)
    parser.add_argument("--big-mb", type=int, default=0, help="also include one big file in the tree download")
    parser.add_argument("--phase", action="append", choices=["tree-download", "upload-files"],
                        help="phases to run (default: both)")
    parser.add_argument("--upload-files", type=int, default=200, help="files for the serial upload phase")
    parser.add_argument("--concurrency", type=int, default=3, help="uploads in flight (workbench default: 3)")
    parser.add_argument("--pref", action="append", default=[], metavar="KEY=VALUE")
    args = parser.parse_args()
    phases = args.phase or ["tree-download", "upload-files"]

    data_dir = tempfile.mkdtemp(prefix="dbx-tree-bench-data-")
    dl_dir = tempfile.mkdtemp(prefix="dbx-tree-bench-dl-")
    os.environ["DBX_SSH_DOWNLOAD_DIR"] = dl_dir  # keep downloads out of ~/Downloads
    client = SidecarClient.start(binary=args.binary, timeout=30, data_dir=data_dir)
    connection_id = "tree-bench"
    session_id = ""
    remote_root = Path(args.remote_root)
    sftp_root = args.sftp_root or args.remote_root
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

        if "tree-download" in phases:
            src = remote_root / "tree-src"
            total = build_tree(src, args.files, args.size, args.dirs)
            if args.big_mb:
                big = src / "big.bin"
                big.write_bytes(os.urandom(1024 * 1024) * args.big_mb)
                total += big.stat().st_size
            want_count, want_digest = tree_digest(src)
            started = time.monotonic()
            info = client.request("sftp/download/tree/start",
                                  {"sessionId": session_id, "remotePath": f"{sftp_root}/tree-src", "saveToLocal": True,
                                   "autonomous": True}, timeout=300)
            plan_s = time.monotonic() - started
            final = wait_terminal(client, info["taskId"])
            seconds = time.monotonic() - started
            local_root = final.get("localPath") or info.get("localPath")
            ok = False
            if local_root and Path(local_root).is_dir():
                got_count, got_digest = tree_digest(Path(local_root))
                ok = (got_count, got_digest) == (want_count, want_digest)
            if not ok:
                print(f"DEBUG final={final} info={info} want={want_count} local={local_root}")
            print(f"BENCH tree_download files={want_count} bytes={total} status={final.get('status')} "
                  f"compression={info.get('compression')} plan_s={plan_s:.2f} seconds={seconds:.2f} "
                  f"files_s={want_count / seconds:.0f} mb_s={perf.mb_s(total, seconds):.1f} verified={ok}")
            if not os.environ.get("KEEP"):
                shutil.rmtree(src, ignore_errors=True)
            if local_root and str(local_root).startswith(dl_dir) and not os.environ.get("KEEP"):
                shutil.rmtree(local_root, ignore_errors=True)

        if "upload-files" in phases:
            dest = remote_root / "upload-dst"
            shutil.rmtree(dest, ignore_errors=True)
            client.request("sftp/createDirectory", {"sessionId": session_id, "path": f"{sftp_root}/upload-dst"}, timeout=30)
            payload = os.urandom(args.size)
            started = time.monotonic()
            upload_many(client, session_id,
                        [f"{sftp_root}/upload-dst/f{index:05d}.dat" for index in range(args.upload_files)],
                        payload, args.concurrency)
            seconds = time.monotonic() - started
            present = len(list(dest.glob("*.dat")))
            print(f"BENCH upload_files concurrency={args.concurrency} files={args.upload_files} present={present} bytes_each={args.size} "
                  f"seconds={seconds:.2f} files_s={args.upload_files / seconds:.0f}")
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
        if not os.environ.get("KEEP"):
            shutil.rmtree(dl_dir, ignore_errors=True)


if __name__ == "__main__":
    main()
