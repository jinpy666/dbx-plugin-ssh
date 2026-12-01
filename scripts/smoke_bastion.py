#!/usr/bin/env python3
"""堡垒机兼容烟测（issue #108）：真实 sidecar 二进制 × 本地模拟堡垒机。

起 `bastion_sim.BastionSshd`（ForceCommand 菜单，形态 A/B/C × exec 通道三种行为），
用 sidecar 走 `connection/connect` + `ssh/session/open`，并以**菜单进程自己记录的
输入事件**为证据，断言：

  * 会话打开后，插件不得向菜单键入任何内容（hook 安装行/启动命令之外的自动应答也一样）；
    即模拟器日志里不能出现 `read` 事件，更不能出现 `enter-target`；
  * 菜单没有被「自动选择」——终端流里没有 `[TARGET ...]` 提示符，菜单一直停在等待输入；
  * 用户显式键入序号仍然正常进入目标，目标 exit 后（形态 A/C）回到菜单且会话仍连接；
  * 形态 B（菜单进程随目标退出，通道被堡垒机关闭）：插件只回收该会话，不影响同一认证
    传输上的其它会话（`reuseAuthenticatedTransport`），并给出 `remote-exit` 而非传输断开；
  * 回归：普通 OpenSSH（PlainSshd）上 hook 仍然安装成功（OSC 7 帧出现）；
  * 关闭自动键入开关（`disable_auto_input`）后即便是 shell 形态也完全不键入。

用法：
    DBX_PLUGIN_SIDECAR=.target/debug/dbx-plugin-ssh python3 scripts/smoke_bastion.py
    python3 scripts/smoke_bastion.py --observe            # 只打印观察结果，不因断言失败退出
    python3 scripts/smoke_bastion.py --only C-shell,plain # 只跑指定场景

依赖：系统 /usr/sbin/sshd、ssh、ssh-keygen、bash（缺失 SKIP exit 0）。全程仅 127.0.0.1 +
临时密钥 + 临时数据目录（/tmp 下），结束时清理 sshd 与 sidecar 进程。
"""

from __future__ import annotations

import argparse
import json
import os
import shutil
import struct
import subprocess
import sys
import tempfile
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))
from bastion_sim import BastionSshd, PlainSshd, tools_available  # noqa: E402
from sidecar_client import SidecarClient, SidecarError, default_binary, lifecycle_params  # noqa: E402

OSC7 = b"\x1b]7;"
TARGET_PROMPT = "[TARGET "
HOOK_NEEDLE = "__DBX_CWD_ACTIVE"
# 插件在会话打开后最迟约 REMOTE_SHELL_DETECTION_TIMEOUT(5s)+1s 才放弃等提示符并兜底装 hook；
# 观察窗口要盖过这个兜底，才能证明「不会装」而不是「还没装」。
OBSERVE_SECS = 8.5


def accept_hostkey(event: dict) -> dict | None:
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


class Probe:
    """一个 sidecar 进程 + 一个或多个会话，累积每个会话的终端输出。"""

    def __init__(self, workdir: Path, name: str):
        self.workdir = workdir
        self.name = name
        self.data_dir = workdir / f"data-{name}"
        self.data_dir.mkdir(parents=True, exist_ok=True)
        self.stderr_path = workdir / f"sidecar-{name}.stderr.log"
        env = dict(os.environ)
        env["DBX_PLUGIN_DATA_DIR"] = str(self.data_dir)
        binary = default_binary()
        if not os.path.exists(binary):
            raise SidecarError(f"sidecar binary not found: {binary} (set DBX_PLUGIN_SIDECAR)")
        self._stderr = open(self.stderr_path, "wb")
        process = subprocess.Popen(
            [binary], stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=self._stderr, env=env
        )
        self.client = SidecarClient(process, process.stdout.fileno(), 30.0)
        self.client.initialize()
        self.streams: dict[str, bytes] = {}
        self.states: dict[str, list[bytes]] = {}
        self.seq = 0

    # -- connection / session -------------------------------------------------

    def connect(self, conn_id: str, port: int, key: Path, extra: dict | None = None) -> None:
        external = {"authentication": "private-key", "private_key_path": str(key)}
        external.update(extra or {})
        connection = {
            "id": conn_id,
            "name": conn_id,
            "db_type": "ssh",
            "host": "127.0.0.1",
            "port": port,
            "username": os.environ.get("USER", "user"),
            "external_config": external,
        }
        self.client.request("connection/connect", lifecycle_params(connection), on_event=accept_hostkey)

    def open_session(self, conn_id: str, workbench: str, reuse: str | None = None) -> str:
        params = {"connectionId": conn_id, "workbenchId": workbench, "cols": 120, "rows": 30}
        if reuse:
            params.update({"reuseAuthenticatedTransport": True, "reuseAuthenticatedSessionId": reuse})
        result = self.client.request("ssh/session/open", params, timeout=60, on_event=accept_hostkey)
        return result["sessionId"]

    # -- pump -----------------------------------------------------------------

    def _absorb(self) -> None:
        for frame in list(self.client.binary_frames):
            self.client.binary_frames.remove(frame)
            channel, data = frame
            prefix = "ssh/terminal/out/"
            if not channel.startswith(prefix):
                continue
            session_id = channel[len(prefix):]
            # TerminalFrame：1 字节流标签 + u64 BE 序号 + 载荷
            if len(data) >= 9 and data[0] in (0, 1, 2):
                tag, payload = data[0], data[9:]
            else:
                tag, payload = 0, data
            if tag == 2:
                self.states.setdefault(session_id, []).append(payload)
            else:
                self.streams[session_id] = self.streams.get(session_id, b"") + payload

    def pump(self, seconds: float, until=None) -> bool:
        deadline = time.monotonic() + seconds
        while time.monotonic() < deadline:
            self._absorb()
            if until and until():
                return True
            self.client.timeout = max(0.2, min(0.5, deadline - time.monotonic()))
            try:
                self.client._pump(None)
            except SidecarError:
                pass
        self._absorb()
        return bool(until and until())

    def text(self, session_id: str) -> str:
        return self.streams.get(session_id, b"").decode("utf-8", "replace")

    def send(self, session_id: str, text: str) -> None:
        self.seq += 1
        self.client.send_binary(f"ssh/terminal/in/{session_id}", struct.pack(">Q", self.seq) + text.encode())

    def session_state_events(self) -> list[dict]:
        return [event for event in self.client.events if event.get("method") == "ssh/session/state"]

    def sessions(self) -> list[dict]:
        return self.client.request("ssh/sessions/list").get("sessions", [])

    def stderr_text(self) -> str:
        self._stderr.flush()
        return self.stderr_path.read_text(errors="replace")

    def close(self) -> None:
        try:
            self.client.close()
        finally:
            self._stderr.close()


class Report:
    def __init__(self, observe: bool):
        self.observe = observe
        self.failures: list[str] = []
        self.rows: list[tuple[str, str, str]] = []

    def check(self, scenario: str, label: str, ok: bool, detail: str = "") -> None:
        self.rows.append((scenario, label, "PASS" if ok else "FAIL"))
        print(f"    [{'PASS' if ok else 'FAIL'}] {label}" + (f"  -- {detail}" if detail and not ok else ""))
        if not ok:
            self.failures.append(f"{scenario}: {label}" + (f" ({detail})" if detail else ""))

    def note(self, text: str) -> None:
        print(f"    note: {text}")


def short(text: str, limit: int = 160) -> str:
    return text.replace("\r", "\\r").replace("\n", "\\n").replace("\x1b", "\\e")[-limit:]


def menu_reads(sim: BastionSshd) -> list[dict]:
    return [event for event in sim.events() if event["ev"] == "read"]


# ---------------------------------------------------------------------------
# 场景
# ---------------------------------------------------------------------------


def scenario_no_auto_input(report: Report, workdir: Path, form: str, exec_mode: str, login_shell: str,
                           extra: dict | None = None, prefs: dict | None = None, label: str | None = None) -> None:
    """会话打开后只观察：插件不得向菜单键入任何内容。"""
    name = label or f"{form}-{exec_mode}-{login_shell}"
    print(f"\n==> {name}: 打开会话后静观 {OBSERVE_SECS}s，菜单不得收到任何输入")
    sim_dir = workdir / f"sim-{name}"
    with BastionSshd(sim_dir, form=form, exec_mode=exec_mode, login_shell=login_shell) as sim:
        probe = Probe(workdir, name)
        try:
            if prefs:
                probe.client.request("local/preferences/set", prefs)
            probe.connect(f"c-{name}", sim.port, sim.client_key, extra)
            sid = probe.open_session(f"c-{name}", f"wb-{name}")
            probe.pump(OBSERVE_SECS)
            text = probe.text(sid)
            events = sim.events()
            reads = menu_reads(sim)
            starts = [event for event in events if event["ev"] == "start"]
            exec_starts = [event for event in starts if event.get("original_command") is not None]
            report.note("菜单事件: " + json.dumps(
                [(e["ev"], short(str(e.get("line") or e.get("target") or e.get("original_command") or ""), 70)) for e in events],
                ensure_ascii=False))
            report.note(f"终端尾部: {short(text)}")
            report.check(name, "菜单进程没有读到任何输入行（无自动键入）", not reads,
                         "读到: " + json.dumps([short(e['line'], 80) for e in reads], ensure_ascii=False))
            report.check(name, "没有被自动选择进入目标（无 enter-target）",
                         not any(e["ev"] == "enter-target" for e in events))
            report.check(name, "终端流里没有目标机提示符", TARGET_PROMPT not in text)
            report.check(name, "菜单提示仍停在等待输入", text.rstrip().endswith("请输入序号:"), short(text, 80))
            report.check(name, "输出里没有 hook 脚本回显", HOOK_NEEDLE not in text)
            if exec_mode == "menu":
                report.note(f"exec 探测在纯 ForceCommand 上启动了 {len(exec_starts)} 个无 TTY 菜单进程")
            alive = [row for row in probe.sessions() if row.get("sessionId") == sid]
            report.check(name, "会话仍然连接", bool(alive))
        finally:
            probe.close()


def scenario_explicit_select(report: Report, workdir: Path) -> None:
    """A/shell：用户显式键入序号能进入目标；目标 exit 后回到菜单且会话仍连接。"""
    name = "A-select-exit"
    print(f"\n==> {name}: 显式选择 → 目标 → exit → 回菜单，会话不断")
    with BastionSshd(workdir / f"sim-{name}", form="A", exec_mode="shell") as sim:
        probe = Probe(workdir, name)
        try:
            probe.connect(f"c-{name}", sim.port, sim.client_key)
            sid = probe.open_session(f"c-{name}", f"wb-{name}")
            probe.pump(1.5, until=lambda: probe.text(sid).rstrip().endswith("请输入序号:"))
            probe.send(sid, "2\r")
            entered = probe.pump(6, until=lambda: "[TARGET db-01]$" in probe.text(sid))
            report.check(name, "键入 2 后进入目标 db-01", entered, short(probe.text(sid)))
            probe.send(sid, "echo marker-$((20+22))\r")
            report.check(name, "目标 shell 可交互", probe.pump(5, until=lambda: "marker-42" in probe.text(sid)))
            before = len(probe.text(sid))
            probe.send(sid, "exit\r")
            back = probe.pump(6, until=lambda: probe.text(sid)[before:].count("请输入序号:") >= 1)
            report.check(name, "exit 后回到堡垒机菜单（同一通道续用）", back, short(probe.text(sid)))
            alive = [row for row in probe.sessions() if row.get("sessionId") == sid]
            report.check(name, "exit 后会话仍连接、无 disconnected 事件",
                         bool(alive) and not probe.session_state_events())
            probe.send(sid, "1\r")
            report.check(name, "回菜单后还能再选一台", probe.pump(6, until=lambda: "[TARGET web-01]$" in probe.text(sid)))
        finally:
            probe.close()


def scenario_target_ssh(report: Report, workdir: Path) -> None:
    """A，目标机是另一个本机 sshd（ssh -tt 链路）：选择、交互、exit 回菜单。"""
    name = "A-target-ssh"
    print(f"\n==> {name}: 目标为另一个本机 sshd")
    with BastionSshd(workdir / f"sim-{name}", form="A", exec_mode="shell", target="ssh") as sim:
        probe = Probe(workdir, name)
        try:
            probe.connect(f"c-{name}", sim.port, sim.client_key)
            sid = probe.open_session(f"c-{name}", f"wb-{name}")
            probe.pump(1.5, until=lambda: probe.text(sid).rstrip().endswith("请输入序号:"))
            probe.send(sid, "3\r")
            report.check(name, "经 ssh 链路进入目标 shell（plain% 提示符）",
                         probe.pump(8, until=lambda: "plain%" in probe.text(sid)), short(probe.text(sid)))
            before = len(probe.text(sid))
            probe.send(sid, "exit\r")
            report.check(name, "目标 sshd 会话 exit 后回菜单",
                         probe.pump(8, until=lambda: "请输入序号:" in probe.text(sid)[before:]), short(probe.text(sid)))
            report.check(name, "会话仍连接", any(r.get("sessionId") == sid for r in probe.sessions()))
        finally:
            probe.close()


def scenario_form_b_exit(report: Report, workdir: Path) -> None:
    """B：目标 exit 后菜单进程退出（堡垒机关闭通道）。插件应只回收该会话、给出 remote-exit。"""
    name = "B-exit-closes-channel"
    print(f"\n==> {name}: 通道被堡垒机关闭时的插件行为")
    with BastionSshd(workdir / f"sim-{name}", form="B", exec_mode="shell") as sim:
        probe = Probe(workdir, name)
        try:
            probe.connect(f"c-{name}", sim.port, sim.client_key)
            first = probe.open_session(f"c-{name}", f"wb1-{name}")
            probe.pump(1.5, until=lambda: probe.text(first).rstrip().endswith("请输入序号:"))
            second = probe.open_session(f"c-{name}", f"wb2-{name}", reuse=first)
            probe.pump(1.5, until=lambda: probe.text(second).rstrip().endswith("请输入序号:"))
            probe.send(first, "1\r")
            report.check(name, "第一会话进入目标", probe.pump(6, until=lambda: "[TARGET web-01]$" in probe.text(first)))
            probe.send(first, "exit\r")
            gone = probe.pump(8, until=lambda: any(e.get("params", {}).get("sessionId") == first for e in probe.session_state_events()))
            events = [e.get("params", {}) for e in probe.session_state_events()]
            report.check(name, "通道关闭后插件上报该会话 disconnected(remote-exit)",
                         gone and any(e.get("reason") == "remote-exit" and e.get("sessionId") == first for e in events),
                         json.dumps(events))
            report.check(name, "同一认证传输上的第二会话不受影响（传输未被拆除）",
                         any(r.get("sessionId") == second for r in probe.sessions()))
            probe.send(second, "2\r")
            report.check(name, "第二会话仍可选择并进入目标",
                         probe.pump(6, until=lambda: "[TARGET db-01]$" in probe.text(second)), short(probe.text(second)))
            stderr = probe.stderr_text()
            report.check(name, "sidecar 日志记录了收线方（channel ended by remote）", "channel ended by remote" in stderr)
        finally:
            probe.close()


def scenario_plain_regression(report: Report, workdir: Path) -> None:
    """回归：普通 OpenSSH 上 hook 仍然安装（OSC 7 帧出现）。"""
    name = "plain-openssh"
    print(f"\n==> {name}: 普通 OpenSSH 服务器 hook 注入回归")
    with PlainSshd(workdir / f"sim-{name}") as sshd:
        probe = Probe(workdir, name)
        try:
            probe.connect(f"c-{name}", sshd.port, sshd.client_key)
            sid = probe.open_session(f"c-{name}", f"wb-{name}")
            ok = probe.pump(15, until=lambda: OSC7 in probe.streams.get(sid, b"") and "plain%" in probe.text(sid))
            report.check(name, "OSC 7 帧出现（hook 已安装）", OSC7 in probe.streams.get(sid, b""), short(probe.text(sid)))
            report.check(name, "提示符为受控 plain%", ok, short(probe.text(sid)))
        finally:
            probe.close()


def scenario_plain_disabled(report: Report, workdir: Path) -> None:
    """关闭自动键入：普通 OpenSSH 上也不装 hook（用户自己选择的开关）。"""
    name = "plain-auto-input-off"
    print(f"\n==> {name}: 关闭自动键入开关 → 普通 OpenSSH 上也不装 hook")
    with PlainSshd(workdir / f"sim-{name}") as sshd:
        probe = Probe(workdir, name)
        try:
            probe.connect(f"c-{name}", sshd.port, sshd.client_key, {"disable_auto_input": True})
            sid = probe.open_session(f"c-{name}", f"wb-{name}")
            probe.pump(OBSERVE_SECS)
            report.check(name, "没有 OSC 7 帧（未装 hook）", OSC7 not in probe.streams.get(sid, b""), short(probe.text(sid)))
            report.check(name, "输出里没有 hook 脚本回显", HOOK_NEEDLE not in probe.text(sid))
            probe.send(sid, "echo still-ok-$((1+1))\r")
            report.check(name, "手动键入仍然正常", probe.pump(5, until=lambda: "still-ok-2" in probe.text(sid)))
        finally:
            probe.close()


def scenario_explicit_toggle(report: Report, workdir: Path, form: str, extra: dict | None = None,
                             label: str | None = None) -> None:
    """前端按持久化偏好在会话打开后立刻调用 ssh/terminal/directoryTracking(enabled=true)
    （App.vue afterSessionConnected）。堡垒机菜单上这条显式路径同样不得键入 hook。"""
    name = label or f"explicit-{form}"
    print(f"\n==> {name}: 打开后立刻显式开启目录跟随（前端 afterSessionConnected 同款），菜单不得收到输入")
    with BastionSshd(workdir / f"sim-{name}", form=form, exec_mode="shell") as sim:
        probe = Probe(workdir, name)
        try:
            probe.connect(f"c-{name}", sim.port, sim.client_key, extra)
            sid = probe.open_session(f"c-{name}", f"wb-{name}")
            probe.client.request("ssh/terminal/directoryTracking", {"sessionId": sid, "enabled": True})
            probe.pump(OBSERVE_SECS)
            states = [state.decode(errors="replace") for state in probe.states.get(sid, [])]
            events = sim.events()
            report.note(f"状态帧: {states}; 菜单事件: {[e['ev'] for e in events]}")
            report.check(name, "菜单进程没有读到任何输入行", not menu_reads(sim),
                         json.dumps([short(e['line'], 60) for e in menu_reads(sim)], ensure_ascii=False))
            report.check(name, "没有被自动选择进入目标", not any(e["ev"] == "enter-target" for e in events))
            report.check(name, "插件回报 directory-tracking-unavailable（前端据此关闭跟随并提示）",
                         "directory-tracking-unavailable" in states, str(states))
            report.check(name, "菜单提示仍停在等待输入", probe.text(sid).rstrip().endswith("请输入序号:"), short(probe.text(sid), 80))
        finally:
            probe.close()


def scenario_explicit_plain(report: Report, workdir: Path) -> None:
    """普通 OpenSSH：显式开启目录跟随仍然装上 hook（回归）。"""
    name = "explicit-plain"
    print(f"\n==> {name}: 普通 OpenSSH 上显式开启目录跟随回归")
    with PlainSshd(workdir / f"sim-{name}") as sshd:
        probe = Probe(workdir, name)
        try:
            probe.connect(f"c-{name}", sshd.port, sshd.client_key)
            sid = probe.open_session(f"c-{name}", f"wb-{name}")
            probe.client.request("ssh/terminal/directoryTracking", {"sessionId": sid, "enabled": True})
            ok = probe.pump(15, until=lambda: OSC7 in probe.streams.get(sid, b""))
            report.check(name, "OSC 7 帧出现", ok, short(probe.text(sid)))
            states = [state.decode(errors="replace") for state in probe.states.get(sid, [])]
            report.check(name, "没有 unavailable 状态帧", "directory-tracking-unavailable" not in states, str(states))
        finally:
            probe.close()


def scenario_plain_explicit_disabled(report: Report, workdir: Path) -> None:
    """关闭自动键入后，普通 OpenSSH 上显式开启也被拒（回报 unavailable）且终端可用。"""
    name = "explicit-plain-off"
    print(f"\n==> {name}: disable_auto_input + 显式开启目录跟随")
    with PlainSshd(workdir / f"sim-{name}") as sshd:
        probe = Probe(workdir, name)
        try:
            probe.connect(f"c-{name}", sshd.port, sshd.client_key, {"disable_auto_input": True})
            sid = probe.open_session(f"c-{name}", f"wb-{name}")
            probe.client.request("ssh/terminal/directoryTracking", {"sessionId": sid, "enabled": True})
            probe.pump(4)
            states = [state.decode(errors="replace") for state in probe.states.get(sid, [])]
            report.check(name, "回报 directory-tracking-unavailable", "directory-tracking-unavailable" in states, str(states))
            report.check(name, "没有 OSC 7 帧", OSC7 not in probe.streams.get(sid, b""))
            probe.send(sid, "echo alive-$((6*7))\r")
            report.check(name, "终端仍可用", probe.pump(5, until=lambda: "alive-42" in probe.text(sid)))
        finally:
            probe.close()


def scenario_plain_startup_commands(report: Report, workdir: Path) -> None:
    """启动命令回归：普通 OpenSSH 上照常执行；disable_auto_input 时不执行。"""
    for label, extra, expect in (("startup-plain", None, True), ("startup-plain-off", {"disable_auto_input": True}, False)):
        print(f"\n==> {label}: 启动命令{'照常执行' if expect else '被禁用'}")
        with PlainSshd(workdir / f"sim-{label}") as sshd:
            probe = Probe(workdir, label)
            try:
                probe.client.request("local/preferences/set", {"startup_commands": {f"c-{label}": {
                    "enabled": True, "commands": [{"command": "echo startup-ran-$((40+2))", "delayMs": 300}]}}})
                probe.connect(f"c-{label}", sshd.port, sshd.client_key, extra)
                sid = probe.open_session(f"c-{label}", f"wb-{label}")
                ran = probe.pump(10, until=lambda: "startup-ran-42" in probe.text(sid).replace("echo startup-ran-$((40+2))", ""))
                report.check(label, "启动命令执行结果" + ("出现" if expect else "不出现"), ran == expect, short(probe.text(sid)))
            finally:
                probe.close()



def scenario_startup_on_menu(report: Report, workdir: Path) -> None:
    """用户显式配置的启动命令（Tabby login-script 语义，常用来替用户在堡垒机菜单里选主机）
    按配置原样键入——这是用户自己的自动化，不受证据门限制；但 hook 不得被额外键入。
    关闭自动键入开关后启动命令也不再键入。"""
    for label, extra, expected in (("C-startup", None, ["echo startup-probe"]), ("C-startup-off", {"disable_auto_input": True}, [])):
        print(f"\n==> {label}: 用户配置的启动命令{'按配置键入、无额外 hook' if expected else '被禁用开关拦下'}")
        with BastionSshd(workdir / f"sim-{label}", form="C", exec_mode="shell") as sim:
            probe = Probe(workdir, label)
            try:
                probe.client.request("local/preferences/set", {"startup_commands": {f"c-{label}": {
                    "enabled": True, "commands": [{"command": "echo startup-probe", "delayMs": 200}]}}})
                probe.connect(f"c-{label}", sim.port, sim.client_key, extra)
                sid = probe.open_session(f"c-{label}", f"wb-{label}")
                probe.pump(OBSERVE_SECS)
                lines = [event["line"] for event in menu_reads(sim)]
                report.note(f"菜单读到的行: {[short(line, 70) for line in lines]}")
                report.check(label, "菜单读到的输入恰为用户配置的启动命令（无 hook 行）", lines == expected, str(lines))
            finally:
                probe.close()


SCENARIOS = {
    "A-shell": lambda r, w: scenario_no_auto_input(r, w, "A", "shell", "bash"),
    "A-shell-zsh": lambda r, w: scenario_no_auto_input(r, w, "A", "shell", "zsh"),
    "B-shell": lambda r, w: scenario_no_auto_input(r, w, "B", "shell", "bash"),
    "B-shell-zsh": lambda r, w: scenario_no_auto_input(r, w, "B", "shell", "zsh"),
    "C-shell": lambda r, w: scenario_no_auto_input(r, w, "C", "shell", "bash"),
    "C-shell-zsh": lambda r, w: scenario_no_auto_input(r, w, "C", "shell", "zsh"),
    "A-menu": lambda r, w: scenario_no_auto_input(r, w, "A", "menu", "bash"),
    "C-menu": lambda r, w: scenario_no_auto_input(r, w, "C", "menu", "bash"),
    "C-reject": lambda r, w: scenario_no_auto_input(r, w, "C", "reject", "bash"),
    "C-startup": scenario_startup_on_menu,
    "C-shell-off": lambda r, w: scenario_no_auto_input(
        r, w, "C", "shell", "bash", extra={"disable_auto_input": True}, label="C-shell-off",
    ),
    "explicit-A": lambda r, w: scenario_explicit_toggle(r, w, "A"),
    "explicit-C": lambda r, w: scenario_explicit_toggle(r, w, "C"),
    "explicit-plain": scenario_explicit_plain,
    "explicit-plain-off": scenario_plain_explicit_disabled,
    "startup-plain": scenario_plain_startup_commands,
    "A-select-exit": scenario_explicit_select,
    "A-target-ssh": scenario_target_ssh,
    "B-exit": scenario_form_b_exit,
    "plain": scenario_plain_regression,
    "plain-off": scenario_plain_disabled,
}


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--observe", action="store_true", help="只打印观察结果，断言失败也 exit 0（取证用）")
    parser.add_argument("--only", default="", help="逗号分隔的场景名")
    parser.add_argument("--keep", action="store_true", help="保留 /tmp/bastion-robust 下的工作目录")
    args = parser.parse_args()

    if not tools_available():
        print("SKIP: 缺少 /usr/sbin/sshd、ssh、ssh-keygen 或 bash")
        return 0
    wanted = [item for item in args.only.split(",") if item] or list(SCENARIOS)
    unknown = [item for item in wanted if item not in SCENARIOS]
    if unknown:
        print(f"unknown scenarios: {unknown}; known: {list(SCENARIOS)}", file=sys.stderr)
        return 2

    base = Path("/tmp/bastion-robust") if Path("/tmp/bastion-robust").exists() else Path(tempfile.gettempdir())
    workdir = Path(tempfile.mkdtemp(prefix="smoke-", dir=base))
    report = Report(args.observe)
    started = time.monotonic()
    try:
        for name in wanted:
            try:
                SCENARIOS[name](report, workdir)
            except Exception as error:  # noqa: BLE001 - 单场景异常不拖垮其它场景
                report.check(name, f"场景执行异常: {type(error).__name__}: {error}", False)
    finally:
        if not args.keep:
            shutil.rmtree(workdir, ignore_errors=True)
        else:
            print(f"\n工作目录保留: {workdir}")
    passed = sum(1 for _, _, status in report.rows if status == "PASS")
    print(f"\n== {passed}/{len(report.rows)} 断言通过，用时 {time.monotonic() - started:.1f}s")
    if report.failures:
        print("失败项:")
        for failure in report.failures:
            print(f"  - {failure}")
        return 0 if args.observe else 1
    print("OK")
    return 0


if __name__ == "__main__":
    sys.exit(main())
