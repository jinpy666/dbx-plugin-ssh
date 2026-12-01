#!/usr/bin/env python3
"""Robustness smoke for the folder-archive (tar) lane's remote extraction.

Targets one-off Linux containers (GNU tar / BusyBox tar / no tar; key auth,
127.0.0.1 only, throwaway key) and drives the real sidecar through the RPC
sequence the workbench uses: sftp/extract/probe -> sftp/upload/* ->
sftp/extract (with sftp/extract/progress events) -> ssh/exec/cancel.

What it proves (docs/PERF_SFTP_TRANSFER.zh-CN.md §8):
  probe       tar capability + free-space probe; missing tar => supported=false
  roundtrip   extract goes through a staging dir and is byte-identical
  merge       existing top-level entry => direct mode, overwrite semantics
  safety      traversal / corrupt / empty archives are refused, nothing leaks
  big         GB-scale archive: progress heartbeats, bytes verified
  slow        extraction slower than the stall timeout but progressing => OK
              (timeout is "no progress", not total duration)
  stall       tar frozen (SIGSTOP) => stall verdict, tar killed, staging gone
  cancel      user cancel mid-extract => tar killed, staging gone, archive kept
  netcut      connection killed mid-extract => remote self-cleans; retry works
  blackhole   TCP up but no bytes flow => client gives up after the heartbeat-lost window,
              the remote job finishes in the background, retry is idempotent
  longslow    >120 s progressing extraction (the old fixed limit) completes
  sudo        sftp/extract with sudo:true (pipe + PTY): staging, cancel, stall
  gz          .tar.gz archive: byte-position progress through gzip, cancel reaps tar+gzip

Container recipe (throwaway, 127.0.0.1 only, temp key; GNU variant adds `tar`, all add sudo/pv/bash):
    Dockerfile:  FROM alpine:3.20
                 ARG GNU_TAR=0
                 RUN apk add --no-cache openssh-server bash coreutils sudo pv && [ "$GNU_TAR" = 1 ] && apk add --no-cache tar || true
                 RUN adduser -D -s /bin/sh tester && ssh-keygen -A   # + authorized_keys for the temp key,
                      # PasswordAuthentication no, AllowUsers tester, sudoers "tester ALL=(ALL) ALL" + a throwaway password
                 CMD ["/usr/sbin/sshd","-D","-e"]
    docker run -d -p 127.0.0.1:2461:22 <gnu image>   # busybox: same image without GNU_TAR; no-tar: rm /bin/tar
    --target name:port:container   (name: gnu | busybox | notar | local; "local" = a macOS sshd, no /proc)

Usage:
    DBX_PLUGIN_SIDECAR=.target/release/dbx-plugin-ssh \
      python3 scripts/smoke_tar_lane_robust.py --target gnu:2461:tar-lane-robust-gnu \
        --key /tmp/tar-lane-robust/keys/client --cases probe,roundtrip,merge,safety
"""

from __future__ import annotations

import argparse
import hashlib
import io
import json
import os
import shutil
import signal
import struct
import subprocess
import sys
import tarfile
import tempfile
import threading
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))
import perf_baseline_test as perf
from sftp_tree_bench import wait_terminal
from sidecar_client import SidecarClient, SidecarError, lifecycle_params

UPLOAD_CHUNK = 256 * 1024
REMOTE_ROOT = "/srv/work"
CHOWN = "chown -R tester"
LOCAL_TARGET = "local"
DATA_DIR = Path("/tmp/tar-lane-robust/data")


# ==== helpers ====


def dx(container: str, command: str, check: bool = False, timeout: int = 600) -> str:
    """Run a shell command inside the container as root (or locally for the macOS sshd target)."""
    argv = ["sh", "-c", command] if container == LOCAL_TARGET else ["docker", "exec", "-u", "root", container, "sh", "-c", command]
    result = subprocess.run(argv, capture_output=True, text=True, timeout=timeout)
    if check and result.returncode != 0:
        raise RuntimeError(f"docker exec failed: {command}\n{result.stdout}{result.stderr}")
    return (result.stdout + result.stderr).strip()


def build_small_archive(entries: list[tuple[str, bytes]]) -> bytes:
    buffer = io.BytesIO()
    with tarfile.open(fileobj=buffer, mode="w", format=tarfile.GNU_FORMAT) as archive:
        for name, data in entries:
            info = tarfile.TarInfo(name)
            info.size = len(data)
            info.mode = 0o644
            info.mtime = 1735689600
            archive.addfile(info, io.BytesIO(data))
    return buffer.getvalue()


def make_big_archive(path: Path, gib: float, small_files: int = 220) -> dict[str, str]:
    """Random-data archive on disk (cached by name+size); returns {member: sha256}."""
    manifest_path = path.with_suffix(".json")
    if path.exists() and manifest_path.exists():
        return json.loads(manifest_path.read_text())
    path.parent.mkdir(parents=True, exist_ok=True)
    hashes: dict[str, str] = {}
    total = int(gib * 1024 ** 3)
    part = 256 * 1024 * 1024
    with tarfile.open(path, mode="w", format=tarfile.GNU_FORMAT) as archive:
        for index in range(small_files):
            data = os.urandom(2048 + index)
            name = f"big/small/f{index:04d}.dat"
            info = tarfile.TarInfo(name)
            info.size, info.mode, info.mtime = len(data), 0o644, 1735689600
            archive.addfile(info, io.BytesIO(data))
            hashes[name] = hashlib.sha256(data).hexdigest()
        written, number = 0, 0
        while written < total:
            size = min(part, total - written)
            digest = hashlib.sha256()
            blob = bytearray()
            for _ in range(0, size, 8 * 1024 * 1024):
                block = os.urandom(min(8 * 1024 * 1024, size - len(blob)))
                blob += block
            digest.update(blob)
            name = f"big/part-{number:03d}.bin"
            info = tarfile.TarInfo(name)
            info.size, info.mode, info.mtime = len(blob), 0o644, 1735689600
            archive.addfile(info, io.BytesIO(bytes(blob)))
            hashes[name] = digest.hexdigest()
            written += size
            number += 1
    manifest_path.write_text(json.dumps(hashes))
    return hashes


class Session:
    """One sidecar + one SSH session against a target port."""

    def __init__(self, binary: str | None, host: str, port: int, user: str, key: str, name: str,
                 sudo_secret: str | None = None, use_pty: bool = False):
        self.data_dir = tempfile.mkdtemp(prefix="dbx-tar-robust-data-")
        self.client = SidecarClient.start(binary=binary, timeout=60, data_dir=self.data_dir)
        self.client.initialize()
        connection = {
            "id": f"tar-robust-{name}", "name": name, "db_type": "ssh", "host": host, "port": port,
            "username": user,
            "external_config": {"authentication": "private-key", "private_key_path": key, "sudo_use_pty": use_pty},
        }
        if sudo_secret:
            connection["connection_secrets"] = {"sudo" + "_password": sudo_secret}
        self.client.request("connection/connect", lifecycle_params(connection), on_event=perf.auto_accept_challenge)
        session = self.client.request("ssh/session/open", {"connectionId": f"tar-robust-{name}", "workbenchId": "bench"},
                                      timeout=60, on_event=perf.auto_accept_challenge)
        self.session_id = session["sessionId"]

    def close(self) -> None:
        try:
            self.client.close()
        finally:
            shutil.rmtree(self.data_dir, ignore_errors=True)

    def request(self, method: str, params: dict, timeout: float = 120, on_event=None) -> dict:
        return self.client.request(method, {"sessionId": self.session_id, **params}, timeout=timeout, on_event=on_event)

    def upload_file(self, local: Path, remote: str) -> float:
        started = time.monotonic()
        size = local.stat().st_size
        info = self.client.request("sftp/upload/start",
                                   {"sessionId": self.session_id, "remotePath": remote, "size": size}, timeout=60)
        task_id = info["taskId"]
        chunk = int(info.get("chunkSize") or UPLOAD_CHUNK)
        offset = 0
        with local.open("rb") as handle:
            while True:
                block = handle.read(chunk)
                if not block:
                    break
                self.client.send_binary(f"sftp/upload/{task_id}", struct.pack(">Q", offset) + block)
                offset += len(block)
        self.wait_acks(task_id, size)
        self.client.request("sftp/upload/finish", {"taskId": task_id}, timeout=3600)
        final = wait_terminal(self.client, task_id)
        if final.get("status") != "completed":
            raise RuntimeError(f"upload failed: {final}")
        return time.monotonic() - started

    def wait_acks(self, task_id: str, total: int) -> None:
        """Chunk staging is asynchronous in the sidecar: finish only after every chunk is acked."""
        if total == 0:
            return
        deadline = time.monotonic() + 3600
        while True:
            acked = [e["params"].get("nextOffset", 0) for e in self.client.events
                     if e.get("method") == "sftp/upload/ack" and e.get("params", {}).get("taskId") == task_id]
            if acked and max(acked) >= total:
                break
            if time.monotonic() > deadline:
                raise AssertionError(f"upload {task_id}: chunk acks timed out")
            try:
                self.client.timeout = 1.0
                self.client._pump(None)
            except Exception:
                pass
            finally:
                self.client.timeout = 60.0
        self.client.events = [e for e in self.client.events
                              if not (e.get("method") == "sftp/upload/ack" and e.get("params", {}).get("taskId") == task_id)]

    def upload_bytes(self, data: bytes, remote: str) -> None:
        tmp = Path(self.data_dir) / "payload.tar"
        tmp.write_bytes(data)
        self.upload_file(tmp, remote)


class Report:
    def __init__(self) -> None:
        self.failures: list[str] = []

    def check(self, name: str, ok: bool, detail: str = "") -> None:
        print(f"    {'PASS' if ok else 'FAIL'} {name}{(' - ' + detail) if detail else ''}", flush=True)
        if not ok:
            self.failures.append(name)


def ps_cmd(container: str) -> str:
    return "ps -ax -o pid,command" if container == LOCAL_TARGET else "ps -o pid,args"


def leftovers(container: str, dest: str) -> dict[str, str]:
    """Everything the extraction must not leave behind."""
    return {
        "staging": dx(container, f"ls -A {dest} 2>/dev/null | grep '^\\.dbx-extract-' || true"),
        "tmp": dx(container, "ls -A /tmp \"${TMPDIR:-/tmp}\" 2>/dev/null | grep '^dbx-tar\\.' || true"),
        "tar": dx(container, ps_cmd(container) + f" | grep -F -e '-C {dest}' | grep -v grep || true"),
    }


def wait_clean(container: str, dest: str, seconds: float = 12.0) -> dict[str, str]:
    deadline = time.monotonic() + seconds
    state = leftovers(container, dest)
    while any(state.values()) and time.monotonic() < deadline:
        time.sleep(0.5)
        state = leftovers(container, dest)
    return state


def remote_hashes(container: str, directory: str) -> dict[str, str]:
    out = dx(container, f"cd {directory} && find . -type f -print0 | xargs -0 sha256sum", timeout=3600)
    hashes = {}
    for line in out.splitlines():
        digest, _, name = line.partition("  ")
        hashes[name.lstrip("./")] = digest
    return hashes


# ==== cases ====


def case_probe(env: "Env") -> None:
    session, report = env.session, env.report
    probe = session.request("sftp/extract/probe", {"destinationPath": f"{REMOTE_ROOT}/not/yet/there", "archiveSize": 1024 * 1024})
    print(f"    probe -> {json.dumps({k: probe.get(k) for k in ('supported', 'tar', 'selfTest', 'flavor', 'gzip', 'progress', 'freeBytes', 'enoughSpace')})}")
    if env.expect == "notar":
        dx(env.container, f"touch {REMOTE_ROOT}/x.tar && chmod 644 {REMOTE_ROOT}/x.tar && chown tester {REMOTE_ROOT}/x.tar")
        report.check("probe: no tar => unsupported", probe.get("supported") is False and probe.get("tar") is False, str(probe.get("reason")))
        try:
            session.request("sftp/extract", {"archivePath": f"{REMOTE_ROOT}/x.tar", "destinationPath": f"{REMOTE_ROOT}/o", "overwrite": True})
            report.check("extract without tar fails cleanly", False, "unexpectedly succeeded")
        except SidecarError as error:
            report.check("extract without tar fails cleanly", True, str(error)[:90])
        return
    report.check("probe: supported", probe.get("supported") is True, str(probe.get("reason")))
    report.check(f"probe: flavor == {env.expect}", probe.get("flavor") == env.expect, str(probe.get("flavor")))
    want_progress = env.expect != "bsd"
    report.check(f"probe: /proc progress {'available' if want_progress else 'absent (blind mode)'}", probe.get("progress") is want_progress)
    report.check("probe: free space reported", isinstance(probe.get("freeBytes"), int) and probe["freeBytes"] > 0)
    huge = session.request("sftp/extract/probe", {"destinationPath": REMOTE_ROOT, "archiveSize": 10 ** 18})
    report.check("probe: absurd archive size => unsupported (space)", huge.get("supported") is False and huge.get("enoughSpace") is False)


def small_entries(prefix: str = "folder", count: int = 203) -> list[tuple[str, bytes]]:
    entries = [(f"{prefix}/d{index % 7}/f{index:03d}.dat", bytes([index % 251]) * (1024 + index)) for index in range(count)]
    entries += [(f"{prefix}/unicode/文件 é 中文名.dat", "unicode payload\n".encode() * 20),
                (f"{prefix}/empty.dat", b""),
                (f"{prefix}/deep/" + "很长的目录名" * 12 + "/payload.bin", os.urandom(300 * 1024))]
    return entries


def verify_entries(container: str, dest: str, entries: list[tuple[str, bytes]]) -> bool:
    remote = remote_hashes(container, dest)
    ok = True
    for name, data in entries:
        if remote.get(name) != hashlib.sha256(data).hexdigest():
            print(f"      MISMATCH {name}")
            ok = False
    return ok


def case_roundtrip(env: "Env") -> None:
    session, report, c = env.session, env.report, env.container
    dest = f"{REMOTE_ROOT}/rt-out"
    dx(c, f"rm -rf {dest} {REMOTE_ROOT}/rt.tar && mkdir -p {REMOTE_ROOT} && {CHOWN} {REMOTE_ROOT}")
    entries = small_entries()
    blob = build_small_archive(entries)
    up = time.monotonic()
    session.upload_bytes(blob, f"{REMOTE_ROOT}/rt.tar")
    up = time.monotonic() - up
    events: list[dict] = []
    started = time.monotonic()
    result = session.request("sftp/extract", {"archivePath": f"{REMOTE_ROOT}/rt.tar", "destinationPath": dest, "overwrite": True,
                                              "archiveSize": len(blob), "execId": "rt-1"},
                             timeout=300, on_event=lambda m: events.append(m) and None)
    took = time.monotonic() - started
    report.check("roundtrip: bytes identical (SHA-256)", verify_entries(c, dest, entries), f"{len(entries)} files")
    report.check("roundtrip: staged mode", result.get("mode") == "staged", str(result))
    state = leftovers(c, dest)
    report.check("roundtrip: no staging dir / temp dir / tar left", not any(state.values()), str(state))
    print(f"BENCH tar-extract-small target={env.name} files={len(entries)} archive_bytes={len(blob)} upload_s={up:.2f} extract_s={took:.2f}")


def case_merge(env: "Env") -> None:
    session, report, c = env.session, env.report, env.container
    dest = f"{REMOTE_ROOT}/merge-out"
    dx(c, f"rm -rf {dest} && mkdir -p {dest}/folder && echo OLD > {dest}/folder/old.txt && echo KEEP > {dest}/folder/keep.txt && {CHOWN} {dest}")
    entries = [("folder/old.txt", b"NEW\n"), ("folder/added.txt", b"ADDED\n")]
    session.upload_bytes(build_small_archive(entries), f"{REMOTE_ROOT}/merge.tar")
    result = session.request("sftp/extract", {"archivePath": f"{REMOTE_ROOT}/merge.tar", "destinationPath": dest, "overwrite": True})
    report.check("merge: direct mode when the top-level entry exists", result.get("mode") == "direct", str(result))
    got = dx(c, f"cat {dest}/folder/old.txt {dest}/folder/keep.txt {dest}/folder/added.txt | tr '\\n' ' '")
    report.check("merge: overwrite + keep + add", got == "NEW KEEP ADDED", got)
    try:
        session.request("sftp/extract", {"archivePath": f"{REMOTE_ROOT}/merge.tar", "destinationPath": dest, "overwrite": False})
        report.check("merge: overwrite=false refused", False, "unexpectedly succeeded")
    except SidecarError as error:
        report.check("merge: overwrite=false refused", "already contains" in str(error), str(error)[:80])


def case_safety(env: "Env") -> None:
    session, report, c = env.session, env.report, env.container
    dest = f"{REMOTE_ROOT}/safe-out"
    dx(c, f"rm -rf {dest} {REMOTE_ROOT}/escape.txt && mkdir -p {dest} && {CHOWN} {dest}")
    session.upload_bytes(build_small_archive([("../escape.txt", b"nope")]), f"{REMOTE_ROOT}/escape.tar")
    try:
        session.request("sftp/extract", {"archivePath": f"{REMOTE_ROOT}/escape.tar", "destinationPath": dest, "overwrite": True})
        # BusyBox tar neutralises leading '/' and '..' itself (lists + extracts the sanitised name),
        # so there is nothing unsafe left to refuse: accept success only if nothing escaped.
        report.check("safety: traversal member rejected (or neutralised by BusyBox tar)", env.expect == "busybox", "extract succeeded")
    except SidecarError as error:
        report.check("safety: traversal member rejected", "escape the destination" in str(error), str(error)[:80])
    report.check("safety: nothing escaped", dx(c, f"ls {REMOTE_ROOT}/escape.txt 2>&1 | grep -c 'No such'") == "1")
    zero = Path(session.data_dir) / "zero.tar"
    zero.write_bytes(bytes(1024 * 1024))
    session.upload_file(zero, f"{REMOTE_ROOT}/zero.tar")
    try:
        session.request("sftp/extract", {"archivePath": f"{REMOTE_ROOT}/zero.tar", "destinationPath": dest, "overwrite": True})
        report.check("safety: empty archive rejected", False, "unexpectedly succeeded")
    except SidecarError as error:
        report.check("safety: empty archive rejected", "empty or could not be listed" in str(error), str(error)[:80])
    good = build_small_archive([("top/a.bin", os.urandom(400_000)), ("top/b.bin", os.urandom(400_000))])
    session.upload_bytes(good[: len(good) // 2], f"{REMOTE_ROOT}/trunc.tar")
    try:
        session.request("sftp/extract", {"archivePath": f"{REMOTE_ROOT}/trunc.tar", "destinationPath": dest, "overwrite": True})
        report.check("safety: truncated archive rejected", False, "unexpectedly succeeded")
    except SidecarError as error:
        report.check("safety: truncated archive rejected", True, str(error)[:100])
    state = leftovers(c, dest)
    report.check("safety: failures leave no staging/temp", not any(state.values()), str(state))
    leftover = dx(c, f"ls -A {dest}")
    # BusyBox neutralised '../escape.txt' into dest/escape.txt on purpose (see above); anything else is a leak.
    report.check("safety: no half-unpacked folder", leftover == ("escape.txt" if env.expect == "busybox" else ""), leftover)


def prepare_big(env: "Env", name: str, gib: float) -> tuple[Path, dict[str, str]]:
    path = DATA_DIR / f"{name}.tar"
    print(f"    preparing {gib} GiB archive {path} ...", flush=True)
    return path, make_big_archive(path, gib)


def case_big(env: "Env") -> None:
    session, report, c = env.session, env.report, env.container
    path, hashes = prepare_big(env, f"big-{env.args.big_gib}", env.args.big_gib)
    dest = f"{REMOTE_ROOT}/big-out"
    dx(c, f"rm -rf {dest} {REMOTE_ROOT}/big.tar && mkdir -p {REMOTE_ROOT} && {CHOWN} {REMOTE_ROOT}")
    up = session.upload_file(path, f"{REMOTE_ROOT}/big.tar")
    size = path.stat().st_size
    progress: list[dict] = []
    started = time.monotonic()
    result = session.request("sftp/extract", {"archivePath": f"{REMOTE_ROOT}/big.tar", "destinationPath": dest, "overwrite": True,
                                              "archiveSize": size, "execId": "big-1"}, timeout=3600,
                             on_event=lambda m: progress.append(m["params"]) if m.get("method") == "sftp/extract/progress" else None)
    took = time.monotonic() - started
    done = [p["doneBytes"] for p in progress if p.get("doneBytes") is not None]
    if env.expect == "bsd":
        # No /proc: heartbeats carry no byte position, only liveness.
        report.check("big: blind-mode run completed (no byte progress expected)", result.get("success") is True and all(p.get("progressKnown") is False for p in progress), f"{len(progress)} events")
    else:
        report.check("big: progress heartbeats arrived", len(done) >= 3, f"{len(done)} events")
        report.check("big: progress is monotonic", all(a <= b for a, b in zip(done, done[1:])))
        report.check("big: final progress reaches archive size", bool(done) and done[-1] >= size * 0.99, f"{done[-1] if done else None}/{size}")
    remote = remote_hashes(c, dest)
    bad = [name for name, digest in hashes.items() if remote.get(name) != digest]
    report.check("big: all bytes identical (SHA-256)", not bad, f"{len(hashes)} files, {len(bad)} bad")
    state = leftovers(c, dest)
    report.check("big: no leftovers", not any(state.values()), str(state))
    print(f"BENCH tar-extract-big target={env.name} archive_gib={size / 1024 ** 3:.2f} upload_s={up:.1f} extract_s={took:.1f} "
          f"heartbeats={len(done)} mode={result.get('mode')}")


def install_slow_tar(container: str, rate: str) -> None:
    """Throttle tar's *reading* with pv: a slow-disk / slow-CPU stand-in that still makes progress.

    The wrapper `exec`s the real tar (so the supervisor's pid file names tar itself and a kill reaches it)
    and feeds it through `pv -L`; pv reads the shared archive fd, so the byte position the heartbeat
    reports advances at the throttled rate.
    """
    real = dx(container, "readlink -f $(command -v tar)")
    dx(container, f"echo {real} > /usr/local/share/real-tar")
    script = f"""#!/bin/bash
REAL=$(cat /usr/local/share/real-tar)
case "$1" in
  # new sidecar: archive arrives on stdin (shared fd); old sidecar: `tar -xf FILE` — throttle both.
  -x*) if [ "$2" = "-" ]; then exec -a tar "$REAL" "$@" < <(pv -q -L {rate})
       else F="$2"; shift 2; exec -a tar "$REAL" -xf - "$@" < <(pv -q -L {rate} "$F"); fi ;;
  *) exec -a tar "$REAL" "$@" ;;
esac
"""
    dx(container, f"cat > /usr/local/bin/tar <<'EOF'\n{script}EOF\nchmod +x /usr/local/bin/tar", check=True)


LOCAL_FAKEBIN = Path("/tmp/tar-lane-robust/fakebin")


def install_delay_tar_local(seconds: int) -> None:
    """macOS sshd target: sshd's SetEnv PATH puts fakebin first; extraction waits `seconds` first."""
    LOCAL_FAKEBIN.mkdir(parents=True, exist_ok=True)
    (LOCAL_FAKEBIN / "delay").write_text(str(seconds))
    wrapper = LOCAL_FAKEBIN / "tar"
    wrapper.write_text('#!/bin/sh\ncase "$1" in\n  -x*) d=$(cat /tmp/tar-lane-robust/fakebin/delay 2>/dev/null); [ -n "$d" ] && sleep "$d" ;;\nesac\nexec /usr/bin/tar "$@"\n')
    wrapper.chmod(0o755)


def remove_delay_tar_local() -> None:
    (LOCAL_FAKEBIN / "delay").unlink(missing_ok=True)


def remove_slow_tar(container: str) -> None:
    dx(container, "rm -f /usr/local/bin/tar /usr/local/share/real-tar; pkill pv 2>/dev/null; true")


def case_slow(env: "Env") -> None:
    session, report, c = env.session, env.report, env.container
    dest = f"{REMOTE_ROOT}/slow-out"
    payload = os.urandom(48 * 1024 * 1024)
    entries = [(f"slow/part{i}.bin", payload[i * 4 * 1024 * 1024:(i + 1) * 4 * 1024 * 1024]) for i in range(12)]
    entries += [(f"slow/s{i:03d}.dat", os.urandom(2048)) for i in range(210)]
    blob = build_small_archive(entries)
    dx(c, f"rm -rf {dest} && mkdir -p {REMOTE_ROOT} && {CHOWN} {REMOTE_ROOT}")
    session.upload_bytes(blob, f"{REMOTE_ROOT}/slow.tar")
    install_slow_tar(c, "2m")
    try:
        progress: list[float] = []
        stall = 10
        started = time.monotonic()
        result = session.request("sftp/extract", {"archivePath": f"{REMOTE_ROOT}/slow.tar", "destinationPath": dest, "overwrite": True,
                                                  "archiveSize": len(blob), "execId": "slow-1", "stallTimeoutSecs": stall}, timeout=600,
                                 on_event=lambda m: progress.append(time.monotonic() - started) if m.get("method") == "sftp/extract/progress" else None)
        took = time.monotonic() - started
    finally:
        remove_slow_tar(c)
    report.check(f"slow: completes although total time ({took:.0f}s) >> stall timeout ({stall}s)", took > stall * 2 and result.get("success") is True, f"{took:.1f}s")
    report.check("slow: bytes identical", verify_entries(c, dest, entries))
    print(f"BENCH tar-extract-slow target={env.name} archive_mib={len(blob) / 1048576:.0f} rate=2MiB/s extract_s={took:.1f} stall_timeout_s={stall}")


def freeze_tar(container: str, signal_name: str) -> None:
    # '[t]ar -x': the bracket keeps this very `sh -c` (whose cmdline contains the pattern) out of the match.
    dx(container, f"pkill -{signal_name} -f '^[t]ar -x' 2>/dev/null; true")


class Throttled:
    """Context manager: install the pv-throttled tar for the duration of a case."""

    def __init__(self, env: "Env", case: str = "") -> None:
        self.env = env
        self.case = case

    def __enter__(self) -> None:
        if self.env.expect != "bsd":
            install_slow_tar(self.env.container, self.env.args.big_rate if self.case == "big" else self.env.args.mid_rate)

    def __exit__(self, *exc) -> None:
        if self.env.expect != "bsd":
            remove_slow_tar(self.env.container)


def prepare_extract_target(env: "Env", name: str, gib: float, dest: str) -> tuple[Path, int]:
    path, _ = prepare_big(env, f"mid-{gib}", gib)
    dx(env.container, f"rm -rf {dest} {REMOTE_ROOT}/{name}.tar && mkdir -p {REMOTE_ROOT} && {CHOWN} {REMOTE_ROOT}")
    env.session.upload_file(path, f"{REMOTE_ROOT}/{name}.tar")
    return path, path.stat().st_size


def case_stall(env: "Env") -> None:
    session, report, c = env.session, env.report, env.container
    dest = f"{REMOTE_ROOT}/stall-out"
    name = f"stall-{env.args.mid_gib}"
    _, size = prepare_extract_target(env, name, env.args.mid_gib, dest)
    frozen = threading.Event()
    started = time.monotonic()
    marks: dict[str, float] = {}

    def on_event(message: dict):
        if message.get("method") == "sftp/extract/progress" and message["params"].get("phase") == "extracting" and not frozen.is_set():
            if (message["params"].get("doneBytes") or 0) > size * 0.05:
                frozen.set()
                marks["frozen"] = time.monotonic()
                freeze_tar(c, "STOP")
        return None

    try:
        session.request("sftp/extract", {"archivePath": f"{REMOTE_ROOT}/{name}.tar", "destinationPath": dest, "overwrite": True,
                                         "archiveSize": size, "execId": "stall-1", "stallTimeoutSecs": 10}, timeout=300, on_event=on_event)
        report.check("stall: verdict", False, "extract unexpectedly succeeded")
    except SidecarError as error:
        verdict_after = time.monotonic() - marks.get("frozen", started)
        report.check("stall: reported as stalled", "stalled" in str(error), str(error)[:140])
        report.check("stall: judged within ~stall timeout (10s) + heartbeat slack", verdict_after < 25, f"{verdict_after:.1f}s after the freeze")
    state = wait_clean(c, dest)
    report.check("stall: tar killed, staging + temp removed", not any(state.values()), str(state))
    report.check("stall: nothing in the destination", dx(c, f"ls -A {dest} 2>/dev/null") == "")
    report.check("stall: archive kept for retry", dx(c, f"test -f {REMOTE_ROOT}/{name}.tar && echo yes") == "yes")
    # Recoverable: the same extract succeeds afterwards.
    result = session.request("sftp/extract", {"archivePath": f"{REMOTE_ROOT}/{name}.tar", "destinationPath": dest, "overwrite": True, "archiveSize": size}, timeout=1800)
    report.check("stall: retry after the failure succeeds", result.get("success") is True and dx(c, f"ls {dest}/big | wc -l") != "0", str(result))


def case_cancel(env: "Env") -> None:
    session, report, c = env.session, env.report, env.container
    dest = f"{REMOTE_ROOT}/cancel-out"
    name = f"cancel-{env.args.mid_gib}"
    _, size = prepare_extract_target(env, name, env.args.mid_gib, dest)
    cancelled = threading.Event()
    marks: dict[str, float] = {}
    blind = env.expect == "bsd"
    if blind:
        install_delay_tar_local(40)

    def reached(params: dict, fraction: float) -> bool:
        # Blind targets (no /proc) report no byte position: cancel on the first extracting heartbeat.
        return params.get("phase") == "extracting" and ((params.get("doneBytes") or 0) > size * fraction if not blind else True)

    def on_event(message: dict):
        if message.get("method") == "sftp/extract/progress" and not cancelled.is_set() and reached(message["params"], 0.10):
            cancelled.set()
            marks["cancel"] = time.monotonic()
            return {"method": "ssh/exec/cancel", "params": {"execId": "cancel-1"}}
        return None

    try:
        session.request("sftp/extract", {"archivePath": f"{REMOTE_ROOT}/{name}.tar", "destinationPath": dest, "overwrite": True,
                                         "archiveSize": size, "execId": "cancel-1"}, timeout=300, on_event=on_event)
        report.check("cancel: verdict", False, "extract unexpectedly succeeded")
    except SidecarError as error:
        report.check("cancel: reported as cancelled", "cancelled" in str(error), str(error)[:100])
    state = wait_clean(c, dest)
    report.check("cancel: tar killed, staging + temp removed (<=12s)", not any(state.values()), str(state))
    report.check("cancel: nothing in the destination", dx(c, f"ls -A {dest} 2>/dev/null") == "")
    report.check("cancel: archive kept", dx(c, f"test -f {REMOTE_ROOT}/{name}.tar && echo yes") == "yes")
    # Direct (merge) mode: tar is killed, partial files are documented as left in place.
    dx(c, f"mkdir -p {dest}/big && echo keep > {dest}/big/keep.txt && {CHOWN} {dest}")
    cancelled.clear()

    def on_event2(message: dict):
        if message.get("method") == "sftp/extract/progress" and not cancelled.is_set() and reached(message["params"], 0.10):
            cancelled.set()
            return {"method": "ssh/exec/cancel", "params": {"execId": "cancel-2"}}
        return None

    try:
        session.request("sftp/extract", {"archivePath": f"{REMOTE_ROOT}/{name}.tar", "destinationPath": dest, "overwrite": True,
                                         "archiveSize": size, "execId": "cancel-2"}, timeout=300, on_event=on_event2)
        report.check("cancel(direct): verdict", False, "extract unexpectedly succeeded")
    except SidecarError as error:
        report.check("cancel(direct): reported as cancelled", "cancelled" in str(error), str(error)[:100])
    state = wait_clean(c, dest)
    report.check("cancel(direct): tar killed, temp removed", not any(state.values()), str(state))
    report.check("cancel(direct): pre-existing files untouched", dx(c, f"cat {dest}/big/keep.txt") == "keep")
    if blind:
        remove_delay_tar_local()


def case_netcut(env: "Env") -> None:
    """Kill the (latency) proxy mid-extract; remote must self-clean; retry works."""
    report, c = env.report, env.container
    if not env.proxy:
        print("    SKIP netcut: needs --proxy-port (a latency_proxy.py in front of the target)")
        return
    dest = f"{REMOTE_ROOT}/netcut-out"
    name = f"netcut-{env.args.mid_gib}"
    _, size = prepare_extract_target(env, name, env.args.mid_gib, dest)
    cut = threading.Event()
    marks: dict[str, float] = {}

    def on_event(message: dict):
        if message.get("method") == "sftp/extract/progress" and message["params"].get("phase") == "extracting" and not cut.is_set():
            if (message["params"].get("doneBytes") or 0) > size * 0.10:
                cut.set()
                marks["cut"] = time.monotonic()
                env.proxy.kill()
        return None

    try:
        env.session.request("sftp/extract", {"archivePath": f"{REMOTE_ROOT}/{name}.tar", "destinationPath": dest, "overwrite": True,
                                             "archiveSize": size, "execId": "netcut-1"}, timeout=300, on_event=on_event)
        report.check("netcut: verdict", False, "extract unexpectedly succeeded")
    except SidecarError as error:
        text = str(error)
        report.check("netcut: reported as interrupted (retry hint)", "interrupted" in text or "closed" in text or "cancelled" in text, text[:160])
        print(f"    error after {time.monotonic() - marks.get('cut', time.monotonic()):.1f}s: {text[:200]}")
    state = wait_clean(c, dest, seconds=20)
    report.check("netcut: remote self-cleaned (tar gone, staging gone)", not any(state.values()), str(state))
    report.check("netcut: nothing half-unpacked in the destination", dx(c, f"ls -A {dest} 2>/dev/null") == "", dx(c, f"ls -A {dest} 2>/dev/null"))
    report.check("netcut: archive still there for the retry", dx(c, f"test -f {REMOTE_ROOT}/{name}.tar && echo yes") == "yes")
    env.restart_proxy()
    env.reconnect()
    result = env.session.request("sftp/extract", {"archivePath": f"{REMOTE_ROOT}/{name}.tar", "destinationPath": dest, "overwrite": True, "archiveSize": size}, timeout=1800)
    ok = result.get("success") is True
    path, hashes = prepare_big(env, f"mid-{env.args.mid_gib}", env.args.mid_gib)
    remote = remote_hashes(c, dest)
    bad = [member for member, digest in hashes.items() if remote.get(member) != digest]
    report.check("netcut: retry after reconnect extracts everything (SHA-256)", ok and not bad, f"{len(bad)} bad")


def case_blackhole(env: "Env") -> None:
    """Network black hole (TCP stays up, no bytes flow): the client side gives up after the heartbeat-lost
    window; the remote job — whose stdout pipe is still open — finishes in the background."""
    report, c = env.report, env.container
    if not env.proxy:
        print("    SKIP blackhole: needs --proxy-port")
        return
    dest = f"{REMOTE_ROOT}/hole-out"
    name = f"hole-{env.args.mid_gib}"
    _, size = prepare_extract_target(env, name, env.args.mid_gib, dest)
    frozen = threading.Event()
    marks: dict[str, float] = {}

    def on_event(message: dict):
        if message.get("method") == "sftp/extract/progress" and message["params"].get("phase") == "extracting" and not frozen.is_set():
            if (message["params"].get("doneBytes") or 0) > size * 0.05:
                frozen.set()
                marks["frozen"] = time.monotonic()
                os.kill(env.proxy.pid, signal.SIGSTOP)
        return None

    env.session.client.timeout = 120
    try:
        env.session.request("sftp/extract", {"archivePath": f"{REMOTE_ROOT}/{name}.tar", "destinationPath": dest, "overwrite": True,
                                             "archiveSize": size, "execId": "hole-1"}, timeout=300, on_event=on_event)
        report.check("blackhole: verdict", False, "extract unexpectedly succeeded")
    except SidecarError as error:
        waited = time.monotonic() - marks.get("frozen", time.monotonic())
        report.check("blackhole: client gives up on heartbeat loss (~60s), with a retry hint", 50 <= waited <= 90 and "interrupted" in str(error), f"{waited:.0f}s: {str(error)[:120]}")
    finally:
        os.kill(env.proxy.pid, signal.SIGCONT)
    # The remote job is still attached to its (open) stdout pipe and was never cancelled: it completes.
    deadline = time.monotonic() + 60
    while time.monotonic() < deadline and any(leftovers(c, dest).values()):
        time.sleep(1)
    state = leftovers(c, dest)
    remote = remote_hashes(c, dest)
    _, hashes = prepare_big(env, f"mid-{env.args.mid_gib}", env.args.mid_gib)
    bad = [member for member, digest in hashes.items() if remote.get(member) != digest]
    report.check("blackhole: remote job finished in the background (complete + no staging)", not bad and not any(state.values()), f"{len(bad)} bad, {state}")
    env.restart_proxy()
    env.reconnect()
    result = env.session.request("sftp/extract", {"archivePath": f"{REMOTE_ROOT}/{name}.tar", "destinationPath": dest, "overwrite": True, "archiveSize": size}, timeout=1800)
    report.check("blackhole: retry is idempotent (direct overwrite)", result.get("success") is True and result.get("mode") == "direct", str(result))


def case_longslow(env: "Env") -> None:
    """A progressing extraction longer than the OLD fixed 120 s limit."""
    session, report, c = env.session, env.report, env.container
    dest = f"{REMOTE_ROOT}/long-out"
    payload = os.urandom(32 * 1024 * 1024)
    entries = [(f"long/part{i}.bin", payload) for i in range(3)]
    entries += [(f"long/s{i:03d}.dat", os.urandom(1024)) for i in range(210)]
    blob = build_small_archive(entries)
    dx(c, f"rm -rf {dest} && mkdir -p {REMOTE_ROOT} && {CHOWN} {REMOTE_ROOT}")
    session.upload_bytes(blob, f"{REMOTE_ROOT}/long.tar")
    install_slow_tar(c, "700k")
    started = time.monotonic()
    error_text = ""
    ok = False
    try:
        session.request("sftp/extract", {"archivePath": f"{REMOTE_ROOT}/long.tar", "destinationPath": dest, "overwrite": True,
                                         "archiveSize": len(blob), "execId": "long-1"}, timeout=900)
        ok = True
    except SidecarError as error:
        error_text = str(error)
    took = time.monotonic() - started
    after_fail = leftovers(c, dest)
    grew = ""
    if not ok:
        before = dx(c, f"du -sk {dest} 2>/dev/null | cut -f1")
        time.sleep(6)
        grew = f"dest {before}KiB -> {dx(c, f'du -sk {dest} 2>/dev/null | cut -f1')}KiB 6s after the failure"
    remove_slow_tar(c)
    print(f"BENCH tar-extract-longslow target={env.name} archive_mib={len(blob) / 1048576:.0f} rate=0.7MiB/s took_s={took:.1f} ok={ok} "
          f"error={error_text[:90]!r} leftover_processes={bool(after_fail['tar'])} {grew}")
    report.check("longslow: progressing >120s extraction completes", ok, error_text[:120])
    if ok:
        report.check("longslow: bytes identical", verify_entries(c, dest, entries))


def docker_cp(container: str, local: Path, remote: str) -> None:
    subprocess.run(["docker", "cp", str(local), f"{container}:{remote}"], check=True, capture_output=True)


def case_sudo(env: "Env") -> None:
    """sftp/extract with sudo:true (root tar into a root-owned tree) in pipe and PTY sudo modes:
    streaming heartbeats through the sudo orchestration, staging, cancel, stall."""
    report, c, args = env.report, env.container, env.args
    sudo_secret = "tarlane-sudo"
    path, hashes = prepare_big(env, f"mid-{args.mid_gib}", args.mid_gib)
    size = path.stat().st_size
    root = "/srv/rootwork"
    dx(c, f"rm -rf {root} && mkdir -p {root} && chmod 755 {root}")
    docker_cp(c, path, f"{root}/big.tar")
    entries = small_entries(count=203)
    blob = build_small_archive(entries)
    small = Path(env.session.data_dir) / "sudo-small.tar"
    small.write_bytes(blob)
    docker_cp(c, small, f"{root}/small.tar")
    for use_pty in (False, True):
        label = "pty" if use_pty else "pipe"
        sess = Session(args.binary, args.host, env.target_port, args.user, args.key, f"{env.name}-sudo-{label}", sudo_secret=sudo_secret, use_pty=use_pty)
        try:
            dest = f"{root}/out-{label}"
            events: list[dict] = []
            started = time.monotonic()
            result = sess.request("sftp/extract", {"archivePath": f"{root}/small.tar", "destinationPath": dest, "overwrite": True, "sudo": True,
                                                   "archiveSize": len(blob), "execId": f"sudo-{label}-1"}, timeout=300,
                                  on_event=lambda m: events.append(m))
            report.check(f"sudo[{label}]: extract succeeds in staged mode", result.get("success") is True and result.get("mode") == "staged", str(result))
            report.check(f"sudo[{label}]: bytes identical", verify_entries(c, dest, entries))
            report.check(f"sudo[{label}]: files are root-owned (ran through sudo)", dx(c, f"stat -c %U {dest}/folder/f000.dat") == "root" or dx(c, f"stat -c %U {dest}/folder/d0/f000.dat") == "root")
            report.check(f"sudo[{label}]: no leftovers", not any(leftovers(c, dest).values()), str(leftovers(c, dest)))
            print(f"    sudo[{label}] small extract {time.monotonic() - started:.2f}s, heartbeats seen: {sum(1 for m in events if m.get('method') == 'sftp/extract/progress')}")

            # cancel mid-extract through sudo
            dest_c = f"{root}/cancel-{label}"
            fired = threading.Event()

            def on_cancel(message: dict, label=label, fired=fired):
                if message.get("method") == "sftp/extract/progress" and message["params"].get("phase") == "extracting" and not fired.is_set():
                    if (message["params"].get("doneBytes") or 0) > size * 0.10:
                        fired.set()
                        return {"method": "ssh/exec/cancel", "params": {"execId": f"sudo-{label}-c"}}
                return None
            try:
                sess.request("sftp/extract", {"archivePath": f"{root}/big.tar", "destinationPath": dest_c, "overwrite": True, "sudo": True,
                                              "archiveSize": size, "execId": f"sudo-{label}-c"}, timeout=300, on_event=on_cancel)
                report.check(f"sudo[{label}]: cancel", False, "extract unexpectedly succeeded")
            except SidecarError as error:
                report.check(f"sudo[{label}]: cancelled mid-extract", "cancelled" in str(error), str(error)[:100])
            state = wait_clean(c, dest_c, seconds=20)
            report.check(f"sudo[{label}]: root tar killed, staging + temp removed", not any(state.values()), str(state))
            report.check(f"sudo[{label}]: nothing in the destination after cancel", dx(c, f"ls -A {dest_c} 2>/dev/null") == "")

            # stall (SIGSTOP the root tar) through sudo
            dest_s = f"{root}/stall-{label}"
            frozen = threading.Event()

            def on_stall(message: dict, frozen=frozen):
                if message.get("method") == "sftp/extract/progress" and message["params"].get("phase") == "extracting" and not frozen.is_set():
                    if (message["params"].get("doneBytes") or 0) > size * 0.05:
                        frozen.set()
                        freeze_tar(c, "STOP")
                return None
            try:
                sess.request("sftp/extract", {"archivePath": f"{root}/big.tar", "destinationPath": dest_s, "overwrite": True, "sudo": True,
                                              "archiveSize": size, "execId": f"sudo-{label}-s", "stallTimeoutSecs": 10}, timeout=300, on_event=on_stall)
                report.check(f"sudo[{label}]: stall", False, "extract unexpectedly succeeded")
            except SidecarError as error:
                report.check(f"sudo[{label}]: stalled verdict", "stalled" in str(error), str(error)[:100])
            state = wait_clean(c, dest_s, seconds=20)
            report.check(f"sudo[{label}]: stalled root tar killed, staging + temp removed", not any(state.values()), str(state))
        finally:
            sess.close()
    dx(c, f"rm -rf {root}")


def case_gz(env: "Env") -> None:
    """A gzip-compressed archive: byte-position progress works through gzip (shared fd), cancel reaps tar + gzip."""
    session, report, c = env.session, env.report, env.container
    path, hashes = prepare_big(env, f"mid-{env.args.mid_gib}", env.args.mid_gib)
    gz = DATA_DIR / f"mid-{env.args.mid_gib}.tar.gz"
    if not gz.exists():
        subprocess.run(f"gzip -1 -c {path} > {gz}", shell=True, check=True)
    size = gz.stat().st_size
    dest = f"{REMOTE_ROOT}/gz-out"
    dx(c, f"rm -rf {dest} {REMOTE_ROOT}/gz.tar.gz && mkdir -p {REMOTE_ROOT} && {CHOWN} {REMOTE_ROOT}")
    session.upload_file(gz, f"{REMOTE_ROOT}/gz.tar.gz")
    progress: list[dict] = []
    started = time.monotonic()
    result = session.request("sftp/extract", {"archivePath": f"{REMOTE_ROOT}/gz.tar.gz", "destinationPath": dest, "overwrite": True,
                                              "archiveSize": size, "execId": "gz-1"}, timeout=3600,
                             on_event=lambda m: progress.append(m["params"]) if m.get("method") == "sftp/extract/progress" else None)
    took = time.monotonic() - started
    # A gzip archive is read twice (listing validates every member, then extraction), so the byte
    # position restarts at 0 when the phase changes: monotonic *per phase*, and the UI labels the phase.
    by_phase: dict[str, list[int]] = {}
    for p in progress:
        if p.get("doneBytes") is not None:
            by_phase.setdefault(p["phase"], []).append(p["doneBytes"])
    done = by_phase.get("extracting", []) + by_phase.get("finalizing", [])  # last beat precedes the end by <= ~2 s
    report.check("gz: progress heartbeats arrived", len(done) >= 3, f"{ {k: len(v) for k, v in by_phase.items()} } events")
    report.check("gz: progress monotonic per phase; extraction reaches the compressed size",
                 all(all(a <= b for a, b in zip(v, v[1:])) for v in by_phase.values()) and bool(done) and done[-1] >= size * 0.99,
                 f"{done[-1] if done else None}/{size}")
    remote = remote_hashes(c, dest)
    bad = [name for name, digest in hashes.items() if remote.get(name) != digest]
    report.check("gz: all bytes identical (SHA-256)", result.get("success") is True and not bad, f"{len(hashes)} files, {len(bad)} bad")
    print(f"BENCH tar-extract-gz target={env.name} gz_mib={size / 1048576:.0f} extract_s={took:.1f} heartbeats={len(done)}")
    # cancel mid-way: neither tar nor its gzip child may survive
    dest_c = f"{REMOTE_ROOT}/gz-cancel"
    fired = threading.Event()

    def on_event(message: dict):
        if message.get("method") == "sftp/extract/progress" and message["params"].get("phase") == "extracting" and not fired.is_set():
            if (message["params"].get("doneBytes") or 0) > size * 0.10:
                fired.set()
                return {"method": "ssh/exec/cancel", "params": {"execId": "gz-c"}}
        return None
    try:
        session.request("sftp/extract", {"archivePath": f"{REMOTE_ROOT}/gz.tar.gz", "destinationPath": dest_c, "overwrite": True,
                                         "archiveSize": size, "execId": "gz-c"}, timeout=300, on_event=on_event)
        report.check("gz: cancel", False, "extract unexpectedly succeeded")
    except SidecarError as error:
        report.check("gz: cancelled mid-extract", "cancelled" in str(error), str(error)[:80])
    state = wait_clean(c, dest_c)
    gzip_left = dx(c, "ps -o pid,args | grep -E '[g]zip' || true")
    report.check("gz: tar + gzip reaped, staging + temp removed", not any(state.values()) and not gzip_left, f"{state} gzip={gzip_left!r}")
    report.check("gz: nothing in the destination", dx(c, f"ls -A {dest_c} 2>/dev/null") == "")


# Cases that need an extraction slow enough to interrupt (heartbeats are ~2 s apart).
THROTTLED_CASES = {"stall", "cancel", "netcut", "sudo", "big", "gz", "blackhole"}

CASES = {
    "probe": case_probe, "roundtrip": case_roundtrip, "merge": case_merge, "safety": case_safety,
    "big": case_big, "slow": case_slow, "stall": case_stall, "cancel": case_cancel,
    "netcut": case_netcut, "longslow": case_longslow, "sudo": case_sudo, "gz": case_gz, "blackhole": case_blackhole,
}


class Env:
    def __init__(self, args: argparse.Namespace, name: str, port: int, container: str, report: Report):
        self.args, self.name, self.port, self.container, self.report = args, name, port, container, report
        self.expect = {"gnu": "gnu", "bb": "busybox", "busybox": "busybox", "notar": "notar", "local": "bsd"}.get(name, name)
        self.proxy: subprocess.Popen | None = None
        self.target_port = port
        if args.proxy_port:
            self.start_proxy()
            self.target_port = args.proxy_port
        self.session = Session(args.binary, args.host, self.target_port, args.user, args.key, name)

    def start_proxy(self) -> None:
        self.proxy = subprocess.Popen([sys.executable, str(Path(__file__).parent / "latency_proxy.py"), "--listen", str(self.args.proxy_port),
                                       "--target-port", str(self.port), "--delay-ms", str(self.args.rtt_ms / 2)],
                                      stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        time.sleep(1.0)

    def restart_proxy(self) -> None:
        if self.proxy:
            self.proxy.kill()
            self.proxy.wait()
        self.start_proxy()

    def reconnect(self) -> None:
        try:
            self.session.close()
        except Exception:
            pass
        self.session = Session(self.args.binary, self.args.host, self.target_port, self.args.user, self.args.key, self.name + "-r")

    def close(self) -> None:
        try:
            self.session.close()
        finally:
            if self.proxy:
                self.proxy.kill()


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--binary", default=None)
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--user", default="tester")
    parser.add_argument("--key", required=True)
    parser.add_argument("--target", action="append", required=True, help="name:port:container (name: gnu|busybox|notar)")
    parser.add_argument("--cases", default="probe,roundtrip,merge,safety")
    parser.add_argument("--proxy-port", type=int, default=0, help="put a latency proxy in front of each target (needed for netcut)")
    parser.add_argument("--rtt-ms", type=float, default=50.0)
    parser.add_argument("--local-root", default="/tmp/tar-lane-robust/remote", help="remote root when the target container is 'local' (macOS sshd)")
    parser.add_argument("--big-gib", type=float, default=1.5)
    parser.add_argument("--mid-gib", type=float, default=0.6)
    parser.add_argument("--big-rate", default="100m", help="pv rate limit for the big case (tar read throughput; real disk is far faster)")
    parser.add_argument("--mid-rate", default="30m", help="pv rate limit for the stall/cancel/netcut/sudo cases (tar read throughput)")
    args = parser.parse_args()
    report = Report()
    global REMOTE_ROOT, CHOWN
    for target in args.target:
        name, port, container = target.split(":")
        if container == LOCAL_TARGET:
            REMOTE_ROOT, CHOWN = args.local_root, "true"
        else:
            REMOTE_ROOT, CHOWN = "/srv/work", "chown -R tester"
        print(f"== target {name} (port {port}, container {container}) cases={args.cases}", flush=True)
        dx(container, f"mkdir -p {REMOTE_ROOT} && {CHOWN} {REMOTE_ROOT}")
        env = Env(args, name, int(port), container, report)
        try:
            for case in args.cases.split(","):
                if env.expect == "notar" and case not in ("probe",):
                    continue
                print(f"  -- {case}", flush=True)
                if case in THROTTLED_CASES:
                    with Throttled(env, case):
                        CASES[case](env)
                else:
                    CASES[case](env)
        finally:
            env.close()
            dx(container, f"rm -rf {REMOTE_ROOT}/*.tar {REMOTE_ROOT}/*-out 2>/dev/null; true")
    print("\nSUMMARY:", "ALL PASS" if not report.failures else f"{len(report.failures)} FAILED: {report.failures}")
    sys.exit(1 if report.failures else 0)


if __name__ == "__main__":
    main()
