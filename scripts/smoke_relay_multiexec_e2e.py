#!/usr/bin/env python3
"""Real-machine E2E for monitor V2 relay + multi-exec against two local SSH containers.

No production hosts, no real credentials: both containers are local
linuxserver/openssh-server instances with the repository's smoke-test user.
Drives the freshly built sidecar over its stdio protocol (no DBX install).

Setup (local only):
    docker run -d --name dbx-ssh-test   -p 2222:2222 \
      -e USER_NAME=sshuser -e USER_PASSWORD=<local smoke password> \
      -e PASSWORD_ACCESS=true linuxserver/openssh-server
    docker run -d --name dbx-ssh-test-2 -p 2223:2222 \
      -e USER_NAME=sshuser -e USER_PASSWORD=<local smoke password> \
      -e PASSWORD_ACCESS=true linuxserver/openssh-server
    cargo build --manifest-path backend/Cargo.toml
    DBX_SSH_SMOKE_PASSWORD=<local smoke password> \
      python3 scripts/smoke_relay_multiexec_e2e.py

The script uses an isolated DBX_PLUGIN_DATA_DIR, so it never touches the real
plugin's known_hosts or transfer history. It also never installs or restarts DBX.

When a local TCP proxy already owns 127.0.0.1:2223 (e.g. a throughput experiment
in another checkout), point the connections at the host's LAN address instead of
loopback: `DBX_SSH_E2E_HOST=192.168.x.x` (and optional `DBX_SSH_E2E_PORT_A/B`).
"""

from __future__ import annotations

import json
import os
import subprocess
import sys
import tempfile
import time
from pathlib import Path

REPO = str(Path(__file__).resolve().parents[1])
sys.path.insert(0, os.path.join(REPO, "scripts"))
from sidecar_client import SidecarClient, SidecarError, lifecycle_params  # noqa: E402

HOST = os.environ.get("DBX_SSH_E2E_HOST", "127.0.0.1")
PORT_A = int(os.environ.get("DBX_SSH_E2E_PORT_A", "2222"))
PORT_B = int(os.environ.get("DBX_SSH_E2E_PORT_B", "2223"))
PASSWORD = os.environ.get("DBX_SSH_SMOKE_PASSWORD")
if not PASSWORD:
    raise SystemExit("DBX_SSH_SMOKE_PASSWORD is required (local smoke container only)")
CONTAINER_A = "dbx-ssh-test"
CONTAINER_B = "dbx-ssh-test-2"
GIB = 1024 ** 3

PASS = 0
FAIL = 0


def ok(name: str, detail: str = "") -> None:
    global PASS
    PASS += 1
    print(f"  ok  {name}" + (f" — {detail}" if detail else ""))


def bad(name: str, detail: str) -> None:
    global FAIL
    FAIL += 1
    print(f"  FAIL {name} — {detail}")


def check(name: str, condition: bool, detail: str = "") -> bool:
    if condition:
        ok(name, detail)
    else:
        bad(name, detail)
    return condition


def must(name: str, condition: bool, detail: str = "") -> None:
    if not check(name, condition, detail):
        raise SystemExit(1)


def docker_exec(container: str, script: str, check_exit: bool = True) -> subprocess.CompletedProcess:
    result = subprocess.run(
        ["docker", "exec", container, "sh", "-c", script],
        capture_output=True,
        text=True,
    )
    if check_exit and result.returncode != 0:
        raise RuntimeError(f"docker exec {container} failed ({result.returncode}): {script}\n{result.stderr}")
    return result


def auto_accept_challenge(event: dict):
    if event.get("method") != "connection/challenge":
        return None
    params = event.get("params", {}).get("params") or event.get("params", {})
    if "challengeId" not in params:
        return None
    return {
        "method": "ssh/host-key/resolve",
        "params": {
            "challengeId": params["challengeId"],
            "operationId": params.get("operationId"),
            "accept": True,
            "remember": True,
        },
    }


def connection(connection_id: str, port: int, read_only: bool = False) -> dict:
    return {
        "id": connection_id,
        "name": connection_id,
        "db_type": "ssh",
        "host": HOST,
        "port": port,
        "username": "sshuser",
        "password": PASSWORD,
        "read_only": read_only,
        "external_config": {"authentication": "password", "read_only": read_only},
    }


def connect(client: SidecarClient, conn: dict) -> None:
    client.request("connection/connect", lifecycle_params(conn), timeout=60, on_event=auto_accept_challenge)
    client.request("connection/test", lifecycle_params(conn), timeout=90, on_event=auto_accept_challenge)
    client.request(
        "ssh/session/open",
        {"connectionId": conn["id"], "workbenchId": f"wb-{conn['id']}", "cols": 120, "rows": 30},
        timeout=60,
        on_event=auto_accept_challenge,
    )


def relay_list(client: SidecarClient) -> list[dict]:
    result = client.request("sftp/relay/list", {}, timeout=30)
    return list(result.get("tasks") or [])


def wait_relay(client: SidecarClient, task_id: str, timeout: float = 90.0) -> dict:
    deadline = time.monotonic() + timeout
    last: dict = {}
    while time.monotonic() < deadline:
        rows = relay_list(client)
        for row in rows:
            if row.get("taskId") == task_id:
                last = row
                if row.get("status") in ("completed", "failed", "cancelled"):
                    return row
        time.sleep(0.2)
    raise RuntimeError(f"relay task {task_id} did not finish; last={json.dumps(last, ensure_ascii=False)}")


def expect_error(name: str, fn) -> str:
    try:
        fn()
    except SidecarError as error:
        ok(name, str(error)[:120])
        return str(error)
    bad(name, "expected an error, call succeeded")
    return ""


def sha_map(container: str, root: str) -> dict[str, str]:
    result = docker_exec(
        container,
        f"cd {root} && find . -type f -print0 | sort -z | xargs -0 sha256sum | sed 's#  \\./#  #'",
    )
    out: dict[str, str] = {}
    for line in result.stdout.splitlines():
        if not line.strip():
            continue
        digest, path = line.split("  ", 1)
        out[path] = digest
    return out


def main() -> int:
    os.environ["DBX_PLUGIN_SIDECAR"] = os.path.join(REPO, "backend/target/debug/dbx-plugin-ssh")
    print("== prepare containers")
    docker_exec(CONTAINER_A, "rm -rf /tmp/relay-src /tmp/relay-dst /tmp/relay-single /tmp/relay-huge /tmp/relay-huge-dst /tmp/relay-multi /tmp/relay-wave2 /tmp/relay-partial-src /tmp/relay-partial-dst")
    docker_exec(CONTAINER_B, "rm -rf /tmp/relay-src /tmp/relay-dst /tmp/relay-single /tmp/relay-huge /tmp/relay-huge-dst /tmp/relay-multi /tmp/relay-wave2 /tmp/relay-partial-src /tmp/relay-partial-dst")
    docker_exec(
        CONTAINER_A,
        "mkdir -p /tmp/relay-src/sub/deep /tmp/relay-dst /tmp/relay-single /tmp/relay-huge && "
        "printf 'alpha\\n' > /tmp/relay-src/a.txt && "
        "dd if=/dev/urandom of=/tmp/relay-src/blob.bin bs=1M count=8 status=none && "
        "printf 'nested\\n' > /tmp/relay-src/sub/nested.txt && "
        "printf 'deep\\n' > /tmp/relay-src/sub/deep/deep.txt && "
        "printf 'dot\\n' > '/tmp/relay-src/a.' && "
        "printf 'plain\\n' > /tmp/relay-src/a && "
        "printf 'space\\n' > '/tmp/relay-src/with space.txt' && "
        "printf 'unicode\\n' > '/tmp/relay-src/中文.txt' && "
        "ln -s a.txt /tmp/relay-src/link.txt && "
        "printf 'stale\\n' > /tmp/relay-single/a.txt && "
        "truncate -s 1G /tmp/relay-huge/huge.bin && "
        "chown -R 911:911 /tmp/relay-src /tmp/relay-dst /tmp/relay-single /tmp/relay-huge",
    )
    docker_exec(
        CONTAINER_B,
        "mkdir -p /tmp/relay-src /tmp/relay-dst /tmp/relay-single /tmp/relay-huge-dst /tmp/relay-multi && "
        "printf 'stale\\n' > /tmp/relay-single/a.txt && "
        "chown -R 911:911 /tmp/relay-src /tmp/relay-dst /tmp/relay-single /tmp/relay-huge-dst /tmp/relay-multi",
    )
    source_hashes = sha_map(CONTAINER_A, "/tmp/relay-src")
    must("fixture has 8 regular files (symlink excluded from checksums)", len(source_hashes) == 8, json.dumps(sorted(source_hashes)))

    data_dir = tempfile.mkdtemp(prefix="dbx-monitor-e2e-")
    print(f"  isolated data dir: {data_dir}")
    client = SidecarClient.start(data_dir=data_dir)
    try:
        info = client.initialize()
        print(f"  sidecar {info.get('name', '?')} {info.get('version', '?')}")

        print("\n== connections")
        conn_a = connection("e2e-a", PORT_A)
        conn_b = connection("e2e-b", PORT_B)
        conn_b_ro = connection("e2e-b-ro", PORT_B, read_only=True)
        connect(client, conn_a)
        connect(client, conn_b)
        connect(client, conn_b_ro)
        ok("three live sessions (A, B, B-read-only)")

        print("\n== relay: directory tree A -> B")
        start = client.request(
            "sftp/relay/start",
            {
                "sourceConnectionId": "e2e-a",
                "sourcePath": "/tmp/relay-src",
                "targetConnectionId": "e2e-b",
                "targetDir": "/tmp/relay-dst",
                "overwrite": False,
            },
            timeout=120,
            on_event=auto_accept_challenge,
        )
        task_dir = start["taskId"]
        check("start reports a directory task", start.get("kind") == "dir", json.dumps(start))
        check("scan sees 8 files / 2 dirs", start.get("files") == 8 and start.get("dirs") == 2, json.dumps(start))
        check("scan total bytes >= 8 MiB", int(start.get("totalBytes") or 0) >= 8 * 1024 * 1024, str(start.get("totalBytes")))

        row = wait_relay(client, task_dir, timeout=180)
        check("directory relay completed", row.get("status") == "completed", row.get("error", ""))
        check("completed row carries transferred == size", int(row.get("transferred") or 0) == int(row.get("size") or 0) == int(start.get("totalBytes") or 0))

        target_hashes = sha_map(CONTAINER_B, "/tmp/relay-dst/relay-src")
        check("target checksums match source exactly", target_hashes == source_hashes,
              f"src={len(source_hashes)} dst={len(target_hashes)}")
        check("trailing-dot and plain names stay distinct",
              docker_exec(CONTAINER_B, "cat '/tmp/relay-dst/relay-src/a.'").stdout == "dot\n"
              and docker_exec(CONTAINER_B, "cat /tmp/relay-dst/relay-src/a").stdout == "plain\n")
        check("space and unicode names are preserved",
              docker_exec(CONTAINER_B, "cat '/tmp/relay-dst/relay-src/with space.txt'").stdout == "space\n"
              and docker_exec(CONTAINER_B, "cat '/tmp/relay-dst/relay-src/中文.txt'").stdout == "unicode\n")
        symlinks = docker_exec(CONTAINER_B, "find /tmp/relay-dst -type l | wc -l").stdout.strip()
        check("symlink was skipped", symlinks == "0", f"symlinks={symlinks}")
        leftovers = docker_exec(CONTAINER_B, "find /tmp/relay-dst -name '.dbx-relay-*' | wc -l").stdout.strip()
        check("no relay temp files remain", leftovers == "0", f"leftovers={leftovers}")

        print("\n== relay: trailing-slash source keeps raw names")
        slash_start = client.request("sftp/relay/start", {
            "sourceConnectionId": "e2e-a", "sourcePath": "/tmp/relay-src/",
            "targetConnectionId": "e2e-b", "targetDir": "/tmp/relay-multi",
            "overwrite": False,
        }, timeout=120, on_event=auto_accept_challenge)
        slash_row = wait_relay(client, slash_start["taskId"], timeout=180)
        check("trailing-slash source completed", slash_row.get("status") == "completed", slash_row.get("error", ""))
        check("trailing-slash source keeps raw names",
              docker_exec(CONTAINER_B, "cat '/tmp/relay-multi/relay-src/a.'").stdout == "dot\n"
              and docker_exec(CONTAINER_B, "cat /tmp/relay-multi/relay-src/a").stdout == "plain\n")

        progress = [
            event for event in client.events
            if event.get("method") == "sftp/transfer/progress"
            and (event.get("params") or {}).get("kind") == "relay"
            and (event.get("params") or {}).get("taskId") == task_dir
        ]
        check("relay progress events streamed", len(progress) > 0, f"events={len(progress)}")
        if progress:
            payload = progress[-1]["params"]
            check("progress carries relay endpoints and file index",
                  payload.get("direction") == "relay"
                  and payload.get("sourceConnectionId") == "e2e-a"
                  and payload.get("targetConnectionId") == "e2e-b"
                  and int(payload.get("fileCount") or 0) == 8,
                  json.dumps({k: payload.get(k) for k in ("direction", "sourceConnectionId", "targetConnectionId", "fileIndex", "fileCount")}))

        history = client.request("sftp/relay/history", {"limit": 50}, timeout=30).get("tasks") or []
        hist_row = next((entry for entry in history if entry.get("taskId") == task_dir), None)
        check("relay history persisted the task", bool(hist_row) and hist_row.get("status") == "completed",
              json.dumps(hist_row, ensure_ascii=False)[:160] if hist_row else "missing")
        file_history = client.request("sftp/transfer/history", {"limit": 50}, timeout=30).get("tasks") or []
        check("upload/download history excludes relay rows",
              all(entry.get("direction") != "relay" for entry in file_history),
              json.dumps([entry.get("direction") for entry in file_history]))

        print("\n== relay: scan failures are not silent")
        docker_exec(
            CONTAINER_A,
            "rm -rf /tmp/relay-scan-bad && mkdir -p /tmp/relay-scan-bad && "
            "printf 'ok\\n' > /tmp/relay-scan-bad/ok.txt && "
            "truncate -s 17G /tmp/relay-scan-bad/big.bin && "
            "chown -R 911:911 /tmp/relay-scan-bad",
        )
        docker_exec(CONTAINER_B, "rm -rf /tmp/relay-scan-bad && mkdir -p /tmp/relay-scan-bad && chown 911:911 /tmp/relay-scan-bad")
        scan_start = client.request("sftp/relay/start", {
            "sourceConnectionId": "e2e-a", "sourcePath": "/tmp/relay-scan-bad",
            "targetConnectionId": "e2e-b", "targetDir": "/tmp/relay-scan-bad", "overwrite": True,
        }, timeout=120)
        scan_row = wait_relay(client, scan_start["taskId"], timeout=120)
        scan_hist = next(
            (entry for entry in (client.request("sftp/relay/history", {"limit": 50}).get("tasks") or [])
             if entry.get("taskId") == scan_start["taskId"]),
            {},
        )
        check("oversized scan failure turns the task failed", scan_row.get("status") == "failed",
              json.dumps(scan_row, ensure_ascii=False)[:200])
        check("scan failure is reported in failedCount", int(scan_hist.get("failedCount") or 0) >= 1,
              json.dumps(scan_hist, ensure_ascii=False)[:200])
        check("readable peer file still copied",
              docker_exec(CONTAINER_B, "cat /tmp/relay-scan-bad/relay-scan-bad/ok.txt 2>/dev/null || echo missing").stdout == "ok\n")
        check("oversized file was not copied",
              docker_exec(CONTAINER_B, "test -e /tmp/relay-scan-bad/relay-scan-bad/big.bin && echo yes || echo no").stdout.strip() == "no")

        print("\n== relay: one blocked subdirectory does not stop its siblings")
        docker_exec(
            CONTAINER_A,
            "rm -rf /tmp/relay-partial-src && mkdir -p /tmp/relay-partial-src/blocked/child && "
            "printf 'top\\n' > /tmp/relay-partial-src/top.txt && "
            "printf 'deep\\n' > /tmp/relay-partial-src/blocked/child/deep.txt && "
            "chown -R 911:911 /tmp/relay-partial-src",
        )
        docker_exec(
            CONTAINER_B,
            "rm -rf /tmp/relay-partial-dst && "
            "mkdir -p /tmp/relay-partial-dst/relay-partial-src/blocked && "
            "chown -R 911:911 /tmp/relay-partial-dst && "
            "chown root:root /tmp/relay-partial-dst/relay-partial-src/blocked && "
            "chmod 555 /tmp/relay-partial-dst/relay-partial-src/blocked",
        )
        partial_start = client.request("sftp/relay/start", {
            "sourceConnectionId": "e2e-a", "sourcePath": "/tmp/relay-partial-src",
            "targetConnectionId": "e2e-b", "targetDir": "/tmp/relay-partial-dst", "overwrite": True,
        }, timeout=120)
        partial_row = wait_relay(client, partial_start["taskId"], timeout=120)
        partial_hist = next(
            (entry for entry in (client.request("sftp/relay/history", {"limit": 50}).get("tasks") or [])
             if entry.get("taskId") == partial_start["taskId"]),
            {},
        )
        check("blocked subdirectory fails the task with a summary", partial_row.get("status") == "failed"
              and int(partial_hist.get("failedCount") or 0) >= 2,
              json.dumps(partial_hist, ensure_ascii=False)[:240])
        check("sibling top-level file still copied",
              docker_exec(CONTAINER_B, "cat /tmp/relay-partial-dst/relay-partial-src/top.txt 2>/dev/null || echo missing").stdout == "top\n")
        check("file under blocked directory was not copied",
              docker_exec(CONTAINER_B, "test -e /tmp/relay-partial-dst/relay-partial-src/blocked/child/deep.txt && echo yes || echo no").stdout.strip() == "no")

        print("\n== relay: conflict + overwrite")
        expect_error(
            "same file target exists without overwrite is refused at start",
            lambda: client.request("sftp/relay/start", {
                "sourceConnectionId": "e2e-a", "sourcePath": "/tmp/relay-src/a.txt",
                "targetConnectionId": "e2e-b", "targetDir": "/tmp/relay-single", "overwrite": False,
            }, timeout=60),
        )
        check("existing target kept its old content",
              docker_exec(CONTAINER_B, "cat /tmp/relay-single/a.txt").stdout == "stale\n")
        over = client.request("sftp/relay/start", {
            "sourceConnectionId": "e2e-a", "sourcePath": "/tmp/relay-src/a.txt",
            "targetConnectionId": "e2e-b", "targetDir": "/tmp/relay-single", "overwrite": True,
        }, timeout=60)
        over_row = wait_relay(client, over["taskId"], timeout=60)
        check("overwrite relay completed", over_row.get("status") == "completed", over_row.get("error", ""))
        check("overwritten content matches source",
              docker_exec(CONTAINER_B, "cat /tmp/relay-single/a.txt").stdout == "alpha\n")

        print("\n== relay: guards")
        message = expect_error(
            "same host is refused",
            lambda: client.request("sftp/relay/start", {
                "sourceConnectionId": "e2e-a", "sourcePath": "/tmp/relay-src/a.txt",
                "targetConnectionId": "e2e-a", "targetDir": "/tmp/relay-dst", "overwrite": True,
            }, timeout=30),
        )
        check("same-host error names the problem", "different" in message.lower() or "same" in message.lower(), message[:100])

        message = expect_error(
            "read-only target is refused",
            lambda: client.request("sftp/relay/start", {
                "sourceConnectionId": "e2e-a", "sourcePath": "/tmp/relay-src/a.txt",
                "targetConnectionId": "e2e-b-ro", "targetDir": "/tmp/relay-dst", "overwrite": True,
            }, timeout=30),
        )
        check("read-only error mentions read-only", "read-only" in message.lower(), message[:120])

        expect_error(
            "source root path is refused",
            lambda: client.request("sftp/relay/start", {
                "sourceConnectionId": "e2e-a", "sourcePath": "/",
                "targetConnectionId": "e2e-b", "targetDir": "/tmp/relay-dst", "overwrite": True,
            }, timeout=30),
        )
        expect_error(
            "relative source path is refused",
            lambda: client.request("sftp/relay/start", {
                "sourceConnectionId": "e2e-a", "sourcePath": "tmp/relay-src",
                "targetConnectionId": "e2e-b", "targetDir": "/tmp/relay-dst", "overwrite": True,
            }, timeout=30),
        )

        print("\n== relay: cancel mid-flight")
        cancel_start = client.request("sftp/relay/start", {
            "sourceConnectionId": "e2e-a", "sourcePath": "/tmp/relay-huge/huge.bin",
            "targetConnectionId": "e2e-b", "targetDir": "/tmp/relay-huge-dst", "overwrite": True,
        }, timeout=120)
        cancel_id = cancel_start["taskId"]
        live_hist = next(
            (entry for entry in (client.request("sftp/relay/history", {"limit": 50}).get("tasks") or [])
             if entry.get("taskId") == cancel_id),
            None,
        )
        check("history never downgrades a live relay to failed",
              live_hist is None or live_hist.get("status") in ("queued", "running", "cancelling", "completed", "cancelled"),
              json.dumps(live_hist, ensure_ascii=False)[:200] if live_hist else "not persisted yet")
        # 取消要落在“已经有进度”的块边界，才能验证终态不回退；若取消早于
        # 首块，0 字节本身也是合法结果。
        observed = 0
        progress_deadline = time.monotonic() + 10
        while time.monotonic() < progress_deadline:
            row = next((entry for entry in relay_list(client) if entry.get("taskId") == cancel_id), None)
            if row is None or row.get("status") in ("completed", "failed", "cancelled"):
                break
            observed = int(row.get("transferred") or 0)
            if observed > 0:
                break
            time.sleep(0.05)
        cancel_result = client.request("sftp/relay/cancel", {"taskId": cancel_id}, timeout=30)
        check("cancel acknowledged the task", cancel_result.get("taskId") == cancel_id,
              json.dumps(cancel_result, ensure_ascii=False))
        cancel_row = wait_relay(client, cancel_id, timeout=60)
        if cancel_row.get("status") == "cancelled":
            ok("cancelled before completion")
            if observed > 0:
                check("cancelled transfer keeps the bytes already copied",
                      int(cancel_row.get("transferred") or 0) >= observed,
                      f"observed={observed} row={json.dumps(cancel_row, ensure_ascii=False)[:160]}")
            else:
                ok("cancel landed before the first copied chunk; byte retention not exercised")
        elif cancel_row.get("status") == "completed":
            ok("transfer outpaced cancel (completed); cancel path not exercised", "local disk too fast")
        else:
            bad("cancel ended in an unexpected state", json.dumps(cancel_row, ensure_ascii=False)[:200])
        leftovers = docker_exec(CONTAINER_B, "find /tmp/relay-huge-dst -name '.dbx-relay-*' | wc -l").stdout.strip()
        check("cancel left no relay temp files", leftovers == "0", f"leftovers={leftovers}")
        final_exists = docker_exec(CONTAINER_B, "test -e /tmp/relay-huge-dst/huge.bin && echo yes || echo no").stdout.strip()
        if cancel_row.get("status") == "cancelled":
            check("cancelled transfer left no final file", final_exists == "no", final_exists)
        else:
            check("completed huge transfer produced the final file", final_exists == "yes", final_exists)

        print("\n== multi-exec")
        result = client.request("ssh/multi-exec", {
            "targets": ["e2e-a", "e2e-b"],
            "command": "printf 'me-%s\\n' \"$(whoami)\"",
            "parallel": 2,
            "timeoutSecs": 30,
            "requestId": "e2e-multi-stream",
        }, timeout=90)
        runs = result.get("runs") or []
        check("two targets returned in order",
              [run.get("connectionId") for run in runs] == ["e2e-a", "e2e-b"],
              json.dumps([run.get("connectionId") for run in runs]))
        check("both runs succeeded with the merged output",
              all(run.get("success") and run.get("exitCode") == 0 and "me-sshuser" in (run.get("output") or "") for run in runs),
              json.dumps(runs, ensure_ascii=False)[:300])
        check("no early stop", result.get("stoppedEarly") is False)
        progress = [
            event.get("params") or {}
            for event in client.events
            if event.get("method") == "ssh/multi-exec/progress"
            and (event.get("params") or {}).get("requestId") == "e2e-multi-stream"
        ]
        check("per-target progress events arrive before the aggregate resolves",
              sorted((payload.get("run") or {}).get("connectionId") for payload in progress)
              == ["e2e-a", "e2e-b"],
              json.dumps(progress, ensure_ascii=False)[:240])

        result = client.request("ssh/multi-exec", {
            "targets": ["e2e-a", "e2e-b"],
            "command": "sudo id",
        }, timeout=60)
        runs = result.get("runs") or []
        check("sudo is refused on every target",
              len(runs) == 2 and all(run.get("success") is False and "privileged" in (run.get("error") or "").lower() for run in runs),
              json.dumps([run.get("error") for run in runs], ensure_ascii=False)[:240])

        result = client.request("ssh/multi-exec", {
            "targets": ["e2e-a"],
            "command": "rm -rf /etc/nginx",
        }, timeout=60)
        run = (result.get("runs") or [{}])[0]
        check("catastrophic rm needs confirmation", run.get("success") is False and "destructive" in (run.get("error") or "").lower(),
              json.dumps(run, ensure_ascii=False)[:200])

        docker_exec(CONTAINER_A, "mkdir -p /tmp/relay-multi && touch /tmp/relay-multi/x && chown -R 911:911 /tmp/relay-multi")
        result = client.request("ssh/multi-exec", {
            "targets": ["e2e-a"],
            "command": "rm -rf /tmp/relay-multi",
        }, timeout=60)
        run = (result.get("runs") or [{}])[0]
        check("routine /tmp cleanup stays allowed without confirmation", run.get("success") is True and run.get("exitCode") == 0,
              json.dumps(run, ensure_ascii=False)[:200])
        check("routine cleanup actually removed the directory",
              docker_exec(CONTAINER_A, "test -e /tmp/relay-multi && echo yes || echo no").stdout.strip() == "no")

        result = client.request("ssh/multi-exec", {
            "targets": ["e2e-b-ro"],
            "command": "touch /tmp/relay-wave2",
        }, timeout=60)
        run = (result.get("runs") or [{}])[0]
        check("read-only connection refuses unknown commands", run.get("success") is False and "read-only" in (run.get("error") or "").lower(),
              json.dumps(run, ensure_ascii=False)[:200])
        result = client.request("ssh/multi-exec", {
            "targets": ["e2e-b-ro"],
            "command": "whoami",
        }, timeout=60)
        run = (result.get("runs") or [{}])[0]
        check("read-only connection allows recognized read-only commands", run.get("success") is True and "sshuser" in (run.get("output") or ""),
              json.dumps(run, ensure_ascii=False)[:200])

        docker_exec(CONTAINER_A, "rm -rf /tmp/relay-wave2")
        docker_exec(CONTAINER_B, "rm -rf /tmp/relay-wave2")
        result = client.request("ssh/multi-exec", {
            "targets": ["e2e-b-ro", "e2e-a", "e2e-b"],
            "command": "touch /tmp/relay-wave2",
            "confirmDestructive": True,
            "parallel": 2,
            "stopOnError": True,
        }, timeout=60)
        runs = result.get("runs") or []
        by_id = {run.get("connectionId"): run for run in runs}
        check("wave gate failure does not block its wave peers",
              result.get("stoppedEarly") is True
              and by_id.get("e2e-b-ro", {}).get("success") is False
              and by_id.get("e2e-a", {}).get("success") is True,
              json.dumps(result, ensure_ascii=False)[:300])
        check("stopped next wave target has no run row", "e2e-b" not in by_id and len(runs) == 2,
              json.dumps([run.get("connectionId") for run in runs]))
        check("wave-1 peer actually executed",
              docker_exec(CONTAINER_A, "test -e /tmp/relay-wave2 && echo yes || echo no").stdout.strip() == "yes")
        check("stopped wave target never executed",
              docker_exec(CONTAINER_B, "test -e /tmp/relay-wave2 && echo yes || echo no").stdout.strip() == "no")

        result = client.request("ssh/multi-exec", {
            "targets": ["e2e-a"],
            "command": "sleep 8",
            "timeoutSecs": 5,
        }, timeout=60)
        run = (result.get("runs") or [{}])[0]
        check("command timeout is reported", run.get("success") is False and "timed out" in (run.get("error") or "").lower(),
              json.dumps(run, ensure_ascii=False)[:200])

        print("\n== relay list/history shape after all runs")
        rows = relay_list(client)
        check("list keeps active + recent finished rows", len(rows) >= 3, f"rows={len(rows)}")
        check("list rows carry relay endpoints",
              all({"sourceConnectionId", "targetConnectionId", "sourcePath", "targetDir"} <= set(row) for row in rows),
              json.dumps(rows[0], ensure_ascii=False)[:200] if rows else "empty")
    finally:
        client.close()

    print(f"\nRESULT: {PASS} passed, {FAIL} failed")
    return 0 if FAIL == 0 else 1


if __name__ == "__main__":
    raise SystemExit(main())
