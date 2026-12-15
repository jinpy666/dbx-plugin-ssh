#!/usr/bin/env python3
"""End-to-end smoke: cancelled remote follow commands must not leak.

W02 regression guard. The cancelled exec channel is torn down by sending
the SSH signal ladder (HUP -> TERM -> KILL, bounded settle windows) before
EOF+CLOSE, so a non-PTY follow command (`tail -f` here, `docker logs -f`
in the UI) dies instead of holding its sshd session against `MaxSessions`.

Cases:
  1. one follow command, cancelled -> remote `pgrep -f` finds nothing within 5s;
  2. 20 rapid start+cancel rounds -> zero strays, and a fresh exec / a fresh
     PTY terminal still open (session slots not exhausted);
  3. cleanup of probe files and (best effort) any leftover processes.

Interface note: the smoke container has no docker, so the log-follow path
(`docker/logs/stream/start`) cannot run here. The equivalent surface is
`ssh/exec` + `ssh/exec/cancel` — the same non-PTY exec channel with the
same cancel teardown (`exec::abort_exec_channel` -> `ssh::exec_cancel`).
`docker/logs/stream/stop` and `monitor/stop` share the identical
`signal_and_close` helper.

"Method not found" answers are SKIP, not FAIL (same convention as
smoke_fs_test.py), so the script passes before and after wiring.

Usage:
    python3 scripts/smoke_exec_cancel.py --port 2223
"""

from __future__ import annotations

import argparse
import json
import re
import struct
import sys
import time
import uuid
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))
from sidecar_client import FRAME_JSON, SidecarClient, SidecarError, lifecycle_params


def step(name: str):
    print(f"\n==> {name}")


class SkipSignal(Exception):
    """Environmental skip (missing method), mirrors smoke_fs_test."""


def missing_method(error: Exception) -> str | None:
    """Return the unregistered method name if the error means 'Method not found'."""
    text = str(error)
    if "Method not found" not in text and "-32601" not in text:
        return None
    match = re.search(r"Method not found:\s*([\w./-]+)", text)
    return match.group(1) if match else ""


def fail(message: str, client: SidecarClient | None = None):
    if client:
        client.close()
    print(f"\nFAIL: {message}", file=sys.stderr)
    sys.exit(1)


def auto_accept_challenge(event: dict) -> dict | None:
    if event.get("method") != "connection/challenge":
        return None
    params = event.get("params", {}).get("params") or event.get("params", {})
    if "challengeId" not in params:
        return None
    print(f"    host-key challenge: {params.get('keyType')} {str(params.get('fingerprint'))[:32]}...")
    return {
        "method": "ssh/host-key/resolve",
        "params": {
            "challengeId": params["challengeId"],
            "operationId": params.get("operationId"),
            "accept": True,
            "remember": True,
        },
    }


def send_async(client: SidecarClient, method: str, params: dict) -> int:
    """Send one request without waiting (cancel must land while exec runs)."""
    request_id = client.next_id
    client.next_id += 1
    message = {"jsonrpc": "2.0", "id": request_id, "method": method, "params": params}
    client._send_raw(FRAME_JSON, json.dumps(message).encode())
    return request_id


def collect(client: SidecarClient, ids: list[int], timeout: float) -> dict[int, dict]:
    """Collect responses for `ids`; errors become {"__error": str} entries."""
    pending = set(ids)
    results: dict[int, dict] = {}
    deadline = time.monotonic() + timeout
    while pending:
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            break
        try:
            kind, payload = client._read_frame(deadline)
        except Exception as error:  # timeout / closed pipe
            for request_id in pending:
                results[request_id] = {"__error": str(error)}
            pending.clear()
            break
        if kind == 1:  # FRAME_BINARY: not expected here
            continue
        message = json.loads(payload)
        message_id = message.get("id")
        if message_id in pending:
            pending.discard(message_id)
            if message.get("error") is not None:
                results[message_id] = {
                    "__error": (
                        f"{message['error'].get('message')}: "
                        f"{message['error'].get('data', '')}"
                    )
                }
            else:
                result = message.get("result")
                results[message_id] = result if isinstance(result, dict) else {}
            continue
        # Notification / unrelated response: challenge answers keep flows moving.
        client.events.append(message)
        reply = auto_accept_challenge(message)
        if isinstance(reply, dict):
            sub = {
                "jsonrpc": "2.0",
                "id": client.next_id,
                "method": reply["method"],
                "params": reply.get("params", {}),
            }
            client.next_id += 1
            client._send_raw(FRAME_JSON, json.dumps(sub).encode())
    for request_id in pending:  # anything never answered
        results[request_id] = {"__error": "no response"}
    return results


class Report:
    def __init__(self):
        self.passed: list[str] = []
        self.skipped: list[tuple[str, str]] = []
        self.failed: list[tuple[str, str]] = []

    def run(self, title: str, method: str, case, needs: str | None = None):
        step(title)
        if needs and needs not in self.passed:
            print(f"SKIP: prerequisite '{needs}' did not pass")
            self.skipped.append((title, f"prerequisite '{needs}' did not pass"))
            return
        try:
            case()
        except SkipSignal as reason:
            print(f"SKIP: {reason}")
            self.skipped.append((title, str(reason)))
        except SidecarError as error:
            missing = missing_method(error)
            if missing is not None:
                print(f"SKIP: {missing or method} not registered yet")
                self.skipped.append((title, f"{missing or method} not registered yet"))
            else:
                print(f"FAIL: {error}")
                self.failed.append((title, str(error)))
        except Exception as error:
            print(f"FAIL: {error}")
            self.failed.append((title, str(error)))
        else:
            print("    PASS")
            self.passed.append(title)


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=2222)
    parser.add_argument("--user", default="sshuser")
    parser.add_argument("--password", default="DbxTest2026")
    args = parser.parse_args()

    started = time.monotonic()
    client = SidecarClient.start(timeout=30)
    report = Report()
    try:
        step("plugin/initialize")
        info = client.initialize()
        print(json.dumps(info, ensure_ascii=False)[:200])

        connection_id = "smoke-cancel-connection"
        workbench_id = "smoke-cancel"
        connection = {
            "id": connection_id,
            "name": "smoke-cancel",
            "db_type": "ssh",
            "host": args.host,
            "port": args.port,
            "username": args.user,
            "password": args.password,
            "external_config": {"authentication": "password"},
        }

        step("connection/connect")
        client.request("connection/connect", lifecycle_params(connection))

        step("connection/test (challenge auto-accepted, remembered)")
        client.request("connection/test", lifecycle_params(connection), timeout=90,
                       on_event=auto_accept_challenge)

        step("ssh/session/open")
        session = client.request(
            "ssh/session/open",
            {"connectionId": connection_id, "workbenchId": workbench_id,
             "cols": 120, "rows": 30},
            timeout=60, on_event=auto_accept_challenge)
        session_id = session.get("sessionId", workbench_id)
        print(f"    session {session_id} opened")

        probe_tag = f"dbx-cancel-probe-{uuid.uuid4().hex[:8]}"
        probe_file = f"/tmp/{probe_tag}"
        # pgrep -f pattern: the tag with one letter bracketed, so the checking
        # shell's own argv (which carries the literal pattern text) never
        # self-matches the regex (`prob[e]` matches only `probe`).
        pgrep_pattern = probe_tag.replace("probe", "prob[e]")
        follow_command = f"tail -f {probe_file}"

        def exec_sync(command: str, timeout: float = 20.0) -> dict:
            return client.request(
                "ssh/exec",
                {"sessionId": session_id, "command": command, "timeoutSecs": 15},
                timeout=timeout, on_event=auto_accept_challenge)

        def stray_pids() -> list[str]:
            """Remote pids still following the probe (empty list = reaped)."""
            out = exec_sync(f"pgrep -f '{pgrep_pattern}' || true")
            lines = [ln.strip() for ln in str(out.get("output", "")).splitlines()]
            return [ln for ln in lines if ln]

        def case_setup_probe_file():
            result = exec_sync(f": > {probe_file} && seq 1 200 >> {probe_file} && echo ready")
            if "ready" not in str(result.get("output", "")):
                raise AssertionError(f"probe file setup failed: {result}")

        def case_cancel_kills_remote_follow_within_5s():
            # Sanity: the follow command is visible remotely before cancel.
            exec_id = f"smoke-cancel-visible-{uuid.uuid4().hex[:6]}"
            exec_req = send_async(client, "ssh/exec", {
                "sessionId": session_id, "command": follow_command,
                "execId": exec_id, "timeoutSecs": 30,
            })
            time.sleep(1.0)  # channel open + exec start
            found = stray_pids()
            if not found:
                raise AssertionError(f"follow command not visible before cancel: pgrep empty")
            print(f"    follow visible as pid {found} before cancel")
            # Cancel and wait for both answers.
            cancel_req = send_async(client, "ssh/exec/cancel", {"execId": exec_id})
            results = collect(client, [exec_req, cancel_req], timeout=35)
            exec_answer = results[exec_req]
            if "__error" not in exec_answer:
                raise AssertionError(
                    f"expected the cancelled exec to error, got: {exec_answer}")
            if "cancel" not in str(exec_answer["__error"]):
                raise AssertionError(f"unexpected exec error: {exec_answer['__error']}")
            cancel_answer = results[cancel_req]
            if "__error" in cancel_answer:
                raise AssertionError(f"cancel failed: {cancel_answer['__error']}")
            # Reaping bound: gone within 5s of the cancel answer.
            deadline = time.monotonic() + 5.0
            while time.monotonic() < deadline:
                if not stray_pids():
                    break
                time.sleep(0.4)
            else:
                raise AssertionError(f"follow still alive 5s after cancel: {stray_pids()}")
            print(f"    remote follow reaped within 5s of cancel (pgrep clean)")

        def case_twenty_rapid_cancels_exhaust_no_slots():
            for i in range(20):
                exec_id = f"smoke-cancel-rapid-{i}-{uuid.uuid4().hex[:6]}"
                exec_req = send_async(client, "ssh/exec", {
                    "sessionId": session_id, "command": follow_command,
                    "execId": exec_id, "timeoutSecs": 30,
                })
                time.sleep(0.25)  # let the channel open + exec start
                cancel_req = send_async(client, "ssh/exec/cancel", {"execId": exec_id})
                results = collect(client, [exec_req, cancel_req], timeout=35)
                if "__error" not in results[exec_req]:
                    raise AssertionError(
                        f"round {i}: cancelled exec did not error: {results[exec_req]}")
                if "__error" in results[cancel_req]:
                    raise AssertionError(f"round {i}: cancel failed: {results[cancel_req]}")
            remaining = stray_pids()
            if remaining:
                raise AssertionError(f"{len(remaining)} stray follow processes after 20 cancels: {remaining}")
            print(f"    20 start+cancel rounds done, 0 stray processes")
            # Session slots must still be available: a fresh exec…
            echo = exec_sync("echo slot-check-ok")
            if "slot-check-ok" not in str(echo.get("output", "")):
                raise AssertionError(f"fresh exec after 20 cancels failed: {echo}")
            print(f"    fresh exec still works after 20 cancels")

        def case_fresh_terminal_still_opens():
            second = client.request(
                "ssh/session/open",
                {"connectionId": connection_id, "workbenchId": "smoke-cancel-second-wb",
                 "cols": 80, "rows": 24},
                timeout=60, on_event=auto_accept_challenge)
            second_id = second.get("sessionId")
            if not second_id:
                raise AssertionError(f"terminal open returned no session: {second}")
            client.request("ssh/session/close", {"sessionId": second_id})
            print(f"    fresh PTY terminal {second_id} opened and closed")

        def case_cleanup():
            # pkill 与 rm 分开发：同一条命令里出现裸 probe 路径会让 pkill -f
            # 连执行清理的 shell 一起匹配杀掉（case 已验证 0 残留，这是兜底）。
            kill = exec_sync(f"pkill -f '{pgrep_pattern}' 2>/dev/null || true; echo killed")
            if "killed" not in str(kill.get("output", "")):
                raise AssertionError(f"leftover kill failed: {kill}")
            result = exec_sync(f"rm -f {probe_file}; echo cleaned")
            if "cleaned" not in str(result.get("output", "")):
                raise AssertionError(f"cleanup failed: {result}")
            print(f"    probe file removed, leftover processes killed")

        report.run("setup probe file", "ssh/exec", case_setup_probe_file)
        report.run("cancel kills remote follow within 5s", "ssh/exec/cancel",
                   case_cancel_kills_remote_follow_within_5s, needs="setup probe file")
        report.run("20 rapid cancels exhaust no slots", "ssh/exec/cancel",
                   case_twenty_rapid_cancels_exhaust_no_slots, needs="setup probe file")
        report.run("fresh terminal still opens", "ssh/session/open",
                   case_fresh_terminal_still_opens)
        report.run("cleanup", "ssh/exec", case_cleanup, needs="setup probe file")
    finally:
        client.close()

    elapsed = time.monotonic() - started
    print(f"\n=== smoke_exec_cancel: {len(report.passed)} passed, "
          f"{len(report.skipped)} skipped, {len(report.failed)} failed "
          f"in {elapsed:.1f}s ===")
    for title, reason in report.skipped:
        print(f"  SKIP: {title}: {reason}")
    for title, reason in report.failed:
        print(f"  FAIL: {title}: {reason}")
    if report.failed:
        sys.exit(1)


if __name__ == "__main__":
    main()
