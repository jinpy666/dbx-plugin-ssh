#!/usr/bin/env python3
"""Folder-archive (tar) upload lane smoke against a one-off local sshd.

Drives the sidecar RPC sequence the workbench folder-archive lane uses
(sftp/upload/start -> binary chunks -> finish -> sftp/extract) and verifies
byte identity remotely (the remote IS this machine, so SHA-256 is checked on
the extracted tree directly). Cases: mixed/unicode/long-name/empty-file
content, symlink members, unsafe-member rejection, corrupt archive, overwrite
semantics, permission failure, mid-push cancel, plus a timing line for the
200-file threshold decision.

    DBX_PLUGIN_SIDECAR=.target/release/dbx-plugin-ssh \
        python3 scripts/smoke_folder_archive.py --port 2442 --rtt-ms 50 \
            --key /tmp/upload-small-sshd/clientkey --remote-root /tmp/upload-small-remote
"""

from __future__ import annotations

import argparse
import hashlib
import io
import os
import shutil
import struct
import sys
import tarfile
import tempfile
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))
import perf_baseline_test as perf
from sftp_tree_bench import wait_terminal
from sidecar_client import SidecarClient, lifecycle_params

UPLOAD_CHUNK = 256 * 1024


def build_archive(entries: list[tuple[str, bytes]], symlinks: list[tuple[str, str]] = ()) -> bytes:
    """POSIX tar with GNU longname/longlink semantics, exactly the wire shape
    the frontend writer emits (file entries only, mode 0644)."""
    buffer = io.BytesIO()
    with tarfile.open(fileobj=buffer, mode="w", format=tarfile.GNU_FORMAT) as archive:
        for name, data in entries:
            info = tarfile.TarInfo(name)
            info.size = len(data)
            info.mode = 0o644
            info.mtime = 1735689600
            archive.addfile(info, io.BytesIO(data))
        for name, target in symlinks:
            info = tarfile.TarInfo(name)
            info.type = tarfile.SYMTYPE
            info.linkname = target
            info.mode = 0o644
            archive.addfile(info)
    return buffer.getvalue()


def wait_acks(client: SidecarClient, task_id: str, total: int) -> None:
    """Chunk staging is asynchronous in the sidecar: finish only after every chunk is acked."""
    if total == 0:
        return
    deadline = time.monotonic() + 120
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


def upload(client: SidecarClient, session_id: str, remote_path: str, data: bytes) -> str:
    info = client.request("sftp/upload/start",
                          {"sessionId": session_id, "remotePath": remote_path, "size": len(data)}, timeout=60)
    task_id = info["taskId"]
    chunk = int(info.get("chunkSize") or UPLOAD_CHUNK)
    offset = 0
    while offset < len(data):
        client.send_binary(f"sftp/upload/{task_id}", struct.pack(">Q", offset) + data[offset:offset + chunk])
        offset += chunk
    wait_acks(client, task_id, len(data))
    client.request("sftp/upload/finish", {"taskId": task_id}, timeout=120)
    return task_id


def upload_paced(client: SidecarClient, session_id: str, remote_path: str, data: bytes, until: int) -> str:
    """Upload only the first `until` bytes (early push starts with them)."""
    info = client.request("sftp/upload/start",
                          {"sessionId": session_id, "remotePath": remote_path, "size": len(data)}, timeout=60)
    task_id = info["taskId"]
    chunk = int(info.get("chunkSize") or UPLOAD_CHUNK)
    offset = 0
    while offset < min(until, len(data)):
        client.send_binary(f"sftp/upload/{task_id}", struct.pack(">Q", offset) + data[offset:offset + chunk])
        offset += chunk
    return task_id


def verify_tree(local: Path, entries: list[tuple[str, bytes]]) -> bool:
    ok = True
    for name, data in entries:
        path = local / name
        if not path.is_file() or hashlib.sha256(path.read_bytes()).digest() != hashlib.sha256(data).digest():
            print(f"MISMATCH {path}")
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
    parser.add_argument("--rtt-ms", type=float, default=50.0)
    parser.add_argument("--threshold-files", type=int, default=200)
    parser.add_argument("--threshold-size", type=int, default=4096)
    args = parser.parse_args()
    sftp_root = args.sftp_root or args.remote_root
    remote_root = args.remote_root

    data_dir = tempfile.mkdtemp(prefix="dbx-archive-smoke-data-")
    client = SidecarClient.start(binary=args.binary, timeout=30, data_dir=data_dir)
    connection_id = "archive-smoke"
    session_id = ""
    failures: list[str] = []
    arc_dir = Path(remote_root) / "arc"
    out_dir = Path(remote_root) / "extract-out"
    shutil.rmtree(arc_dir, ignore_errors=True)
    shutil.rmtree(out_dir, ignore_errors=True)

    def check(name: str, ok: bool, detail: str = "") -> None:
        print(f"    {'PASS' if ok else 'FAIL'} {name}{(' - ' + detail) if detail else ''}")
        if not ok:
            failures.append(name)

    def extract(archive_path: str, overwrite: bool) -> None:
        client.request("sftp/extract", {
            "sessionId": session_id, "archivePath": archive_path,
            "destinationPath": f"{sftp_root}/extract-out", "overwrite": overwrite,
        }, timeout=180)

    try:
        client.initialize()
        client.request("connection/connect", lifecycle_params({
            "id": connection_id, "name": "bench", "db_type": "ssh", "host": args.host, "port": args.port,
            "username": args.user,
            "external_config": {"authentication": "private-key", "private_key_path": args.key},
        }), on_event=perf.auto_accept_challenge)
        session = client.request("ssh/session/open", {"connectionId": connection_id, "workbenchId": "bench"},
                                 timeout=60, on_event=perf.auto_accept_challenge)
        session_id = session["sessionId"]
        client.request("sftp/createDirectory", {"sessionId": session_id, "path": f"{sftp_root}/arc"}, timeout=30)

        # 1) mixed archive: threshold-scale file count, unicode names, empty
        #    file, one >100-byte path (GNU longname), one 1 MiB payload. The
        #    frontend emits file entries only, so no directory entries here.
        entries = [(f"folder-{index:03d}/f{index:03d}.dat", bytes([index % 251]) * (1024 + index))
                   for index in range(args.threshold_files)]
        entries += [
            ("unicode-dir/文件 é 中文名.dat", "unicode payload\n".encode() * 20),
            ("empty-file.dat", b""),
            ("deep/" + "很长的目录名" * 12 + "/payload.bin", os.urandom(1024 * 1024)),
        ]
        blob = build_archive(entries)
        archive_remote = f"{sftp_root}/arc/mixed.tar"
        started = time.monotonic()
        task_id = upload(client, session_id, archive_remote, blob)
        final = wait_terminal(client, task_id)
        uploaded = time.monotonic() - started
        check("mixed archive upload", final.get("status") == "completed",
              str({k: final.get(k) for k in ("status", "error")}))
        started = time.monotonic()
        extract(archive_remote, overwrite=True)
        extract_seconds = time.monotonic() - started
        ok = verify_tree(out_dir, entries)
        check("mixed archive bytes (SHA-256)", ok, f"{len(entries)} files")
        print(f"BENCH tar-lane files={len(entries)} archive_bytes={len(blob)} "
              f"upload_s={uploaded:.2f} extract_s={extract_seconds:.2f} "
              f"total_s={uploaded + extract_seconds:.2f} rtt_ms={args.rtt_ms} verified={ok}")

        # 2) symlink member passes through the remote tar.
        link_entries = [("real.txt", b"target")]
        link_blob = build_archive(link_entries, symlinks=[("link-to-real.txt", "real.txt")])
        wait_terminal(client, upload(client, session_id, f"{sftp_root}/arc/links.tar", link_blob))
        extract(f"{sftp_root}/arc/links.tar", overwrite=True)
        link = out_dir / "link-to-real.txt"
        check("symlink member", link.is_symlink() and os.readlink(link) == "real.txt")

        # 3) unsafe members must be refused before any extraction.
        escape = build_archive([("../escape.txt", b"nope")])
        wait_terminal(client, upload(client, session_id, f"{sftp_root}/arc/escape.tar", escape))
        try:
            extract(f"{sftp_root}/arc/escape.tar", overwrite=True)
            check("traversal member rejected", False, "extract unexpectedly succeeded")
        except Exception as error:
            check("traversal member rejected", "escape the destination" in str(error), str(error)[:80])
        check("no file escaped the destination", not (out_dir / "escape.txt").exists()
              and not (Path(remote_root) / "escape.txt").exists())

        # 4) corrupt archive: all-zero blocks list as empty.
        wait_terminal(client, upload(client, session_id, f"{sftp_root}/arc/corrupt.tar", bytes(1024 * 1024)))
        try:
            extract(f"{sftp_root}/arc/corrupt.tar", overwrite=True)
            check("corrupt archive rejected", False, "extract unexpectedly succeeded")
        except Exception as error:
            check("corrupt archive rejected", "empty or could not be listed" in str(error), str(error)[:80])

        # 5) overwrite semantics: re-extract with overwrite succeeds; a third
        #    run without overwrite reports the existing top-level entry.
        extract(archive_remote, overwrite=True)
        try:
            extract(archive_remote, overwrite=False)
            check("extract without overwrite refused", False, "unexpectedly succeeded")
        except Exception as error:
            check("extract without overwrite refused", "already contains" in str(error), str(error)[:80])

        # 6) permission failure: read-only destination surfaces the tar error.
        out_dir.chmod(0o555)
        try:
            extract(archive_remote, overwrite=True)
            check("read-only destination rejected", False, "unexpectedly succeeded")
        except Exception as error:
            check("read-only destination rejected", True)
        finally:
            out_dir.chmod(0o755)

        # 7) cancel mid-push: a >4 MiB archive gets the early push, which must
        #    remove its remote staging file when cancelled. Pause is a
        #    download-only RPC and has no upload lane to pause.
        big = build_archive([(f"big/f{index:04d}.dat", os.urandom(8192)) for index in range(2000)])
        task_id = upload_paced(client, session_id, f"{sftp_root}/arc/cancel.tar", big, 2 * UPLOAD_CHUNK)
        client.request("sftp/transfer/cancel", {"taskId": task_id, "reason": "smoke"}, timeout=30)
        final = wait_terminal(client, task_id)
        check("mid-push cancel", final.get("status") == "cancelled", str(final.get("status")))
        leftovers = sorted(p.name for p in arc_dir.glob(".dbx-upload-*"))
        check("cancel removes remote staging", not leftovers, str(leftovers))
        check("cancelled archive not on remote", not (arc_dir / "cancel.tar").exists())
        shutil.rmtree(arc_dir, ignore_errors=True)
        shutil.rmtree(out_dir, ignore_errors=True)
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
    if failures:
        print(f"SMOKE FAIL: {failures}")
        sys.exit(1)
    print("SMOKE PASS")


if __name__ == "__main__":
    main()
