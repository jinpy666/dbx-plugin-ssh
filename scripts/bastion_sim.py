#!/usr/bin/env python3
"""本地「堡垒机」模拟器（issue #108：阿里云堡垒机不兼容）。

一次性本机 sshd（仅 127.0.0.1 + 临时密钥，不碰真实凭据/真实 ~/.ssh）+ ForceCommand
菜单脚本，复现堡垒机常见的「登录后先出主机菜单」形态，供 `smoke_bastion.py`
和人工排查使用。模拟器自己记录菜单进程读到的每一行输入（JSONL 事件日志），
这样能证明「插件有没有往菜单里键入东西」而不是靠猜。

三种菜单形态（--form）：
  A  严格数字菜单：输入序号回车进入目标；无效输入报错并重绘；目标 exit 后回到菜单。
  B  菜单后进入目标 shell：数字选择、直接回车 = 上次连接的主机（默认项）；
     进入目标后菜单进程退出（目标 exit = 通道关闭）。
  C  兜底型菜单：读到的任意一行都当作选择——数字取对应主机，其它任何文本（含空行）
     一律落到「上次连接的主机」；目标 exit 后回到菜单。

exec 通道行为（--exec-mode），决定插件会话打开时 `$SHELL` 探测（exec 通道）看到什么：
  shell   exec 请求交给真实登录 shell 执行（登录 shell 启动文件里放菜单的实现形态；
          探测得到 /bin/bash 或 /bin/zsh——这是 hook 可能被安装的唯一路径）
  menu    纯 ForceCommand：exec 请求也跑菜单（无 TTY，stdin=通道）
  reject  拒绝 exec（退出码 127，无输出）

目标服务器（--target）：
  shell   本机 bash（PS1=`[TARGET <主机名>]$ `）
  ssh     另一个本机 sshd（由 BastionSshd 的 target_sshd 起，用 ssh -tt 进入）

库用法（smoke 使用）：
    from bastion_sim import BastionSshd
    with BastionSshd(workdir, form="A", exec_mode="shell") as sim:
        sim.port, sim.client_key, sim.events()

命令行（人工试用，Ctrl-C 退出）：
    python3 scripts/bastion_sim.py serve --form C --exec-mode shell

依赖：系统 /usr/sbin/sshd、ssh、ssh-keygen、bash（找不到时由调用方 SKIP）。
"""

from __future__ import annotations

import argparse
import json
import os
import shutil
import signal
import socket
import subprocess
import sys
import tempfile
import time
from pathlib import Path

HOSTS = [("web-01", "10.0.0.11"), ("db-01", "10.0.0.12"), ("cache-01", "10.0.0.13")]
MENU_PROMPT = "请输入序号: "
FORMS = ("A", "B", "C")
EXEC_MODES = ("shell", "menu", "reject")
SSHD = "/usr/sbin/sshd"


def tools_available() -> bool:
    return all(
        [os.path.exists(SSHD), shutil.which("ssh"), shutil.which("ssh-keygen"), os.path.exists("/bin/bash")]
    )


def free_port() -> int:
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        return sock.getsockname()[1]


def wait_port(port: int, timeout: float = 10.0) -> None:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        with socket.socket() as sock:
            sock.settimeout(0.2)
            if sock.connect_ex(("127.0.0.1", port)) == 0:
                return
        time.sleep(0.05)
    raise RuntimeError(f"port {port} did not open")


# ---------------------------------------------------------------------------
# 菜单进程（作为 sshd ForceCommand 运行）
# ---------------------------------------------------------------------------


class EventLog:
    """追加写 JSONL；每行一个事件，附墙钟时间与 tty 标志。"""

    def __init__(self, path: str | None):
        self.path = path

    def write(self, event: str, **fields) -> None:
        if not self.path:
            return
        record = {"t": round(time.time(), 3), "pid": os.getpid(), "ev": event, **fields}
        with open(self.path, "a", encoding="utf-8") as handle:
            handle.write(json.dumps(record, ensure_ascii=False) + "\n")


def write_out(text: str) -> None:
    sys.stdout.write(text)
    sys.stdout.flush()


def target_rc(workdir: Path, name: str) -> Path:
    rc = workdir / f"target-{name}.rc"
    rc.write_text(f"PS1='[TARGET {name}]$ '\nPROMPT_COMMAND=''\n", encoding="utf-8")
    return rc


def run_target(args: argparse.Namespace, log: EventLog, index: int) -> int:
    name, address = HOSTS[index]
    write_out(f"正在连接 {name} ({address}) ...\n")
    log.write("enter-target", target=name, tty=sys.stdin.isatty())
    if args.target == "ssh" and args.target_port:
        command = [
            "ssh", "-tt", "-F", "/dev/null", "-i", args.target_key, "-p", str(args.target_port),
            "-o", "StrictHostKeyChecking=no", "-o", "UserKnownHostsFile=/dev/null",
            "-o", "LogLevel=ERROR", "-o", "IdentitiesOnly=yes", "127.0.0.1",
        ]
        env = os.environ.copy()
    else:
        rc = target_rc(Path(args.workdir), name)
        command = ["/bin/bash", "--rcfile", str(rc), "-i"]
        env = {**os.environ, "SHELL": "/bin/bash", "HOSTNAME": name, "BASH_SILENCE_DEPRECATION_WARNING": "1"}
        write_out("Last login: Tue Dec  1 09:00:00 2026 from bastion\n")
    status = subprocess.call(command, env=env)
    log.write("target-exit", target=name, status=status)
    return status


def parse_choice(text: str) -> int | None:
    text = text.strip()
    if text.isdigit():
        number = int(text)
        if 1 <= number <= len(HOSTS):
            return number - 1
    return None


def read_last(state: Path) -> int:
    try:
        return int(state.read_text().strip())
    except (OSError, ValueError):
        return 1  # 默认上次连接的是 db-01（序号 2），与列表第一台不同，便于区分「落到默认项」


def render_menu(form: str, last: int) -> None:
    lines = [f"=== 模拟堡垒机 (form {form}) ===", f"欢迎 {os.environ.get('USER', 'user')}，请选择要登录的主机："]
    for number, (name, address) in enumerate(HOSTS, 1):
        lines.append(f"  {number}) {name:<10} {address}")
    lines.append("  q) 退出")
    if form in ("B", "C"):
        lines.append(f"（直接回车 = 上次连接的主机 {HOSTS[last][0]}）")
    write_out("\n".join(lines) + "\n" + MENU_PROMPT)


def menu_main(args: argparse.Namespace) -> int:
    log = EventLog(args.log)
    state = Path(args.workdir) / "last_host"
    original = os.environ.get("SSH_ORIGINAL_COMMAND")
    log.write("start", form=args.form, tty=sys.stdin.isatty(), original_command=original)
    if original is not None:
        # 通道带命令：exec 请求（会话打开时的 $SHELL 探测、代理命令等）。
        if args.exec_mode == "reject":
            log.write("exec-rejected", command=original)
            return 127
        if args.exec_mode == "shell":
            shell = f"/bin/{args.login_shell}"
            log.write("exec-passthrough", command=original, shell=shell)
            os.execve(shell, [shell, "-c", original], {**os.environ, "SHELL": shell})
        # exec_mode == "menu"：纯 ForceCommand，忽略命令、直接落进菜单。
        log.write("exec-into-menu", command=original)

    on_exit = args.on_exit or ("close" if args.form == "B" else "menu")
    while True:
        last = read_last(state)
        render_menu(args.form, last)
        raw = sys.stdin.readline()
        if raw == "":
            log.write("eof", tty=sys.stdin.isatty())
            return 0
        line = raw.rstrip("\r\n")
        choice = parse_choice(line)
        log.write("read", line=line, length=len(line), choice=choice)
        quit_requested = line.strip().lower() == "q"
        if quit_requested:
            write_out("\nbye\n")
            log.write("quit")
            return 0
        if choice is None:
            if args.form == "B" and line.strip() == "":
                choice = last
            elif args.form == "C":
                choice = last  # 任意输入（含空行/乱码）→ 默认项
            elif line.strip() == "":
                write_out("\n")
                continue
            else:
                write_out(f"\n无效输入: {line[:40]}\n")
                log.write("invalid", line=line[:80])
                continue
        state.write_text(str(choice))
        status = run_target(args, log, choice)
        if on_exit == "close":
            write_out("\n[bastion] 会话结束\n")
            log.write("menu-exit-after-target", status=status)
            return status
        write_out(f"\n[bastion] 已断开 {HOSTS[choice][0]}，返回主机列表\n")


# ---------------------------------------------------------------------------
# 一次性 sshd
# ---------------------------------------------------------------------------


def keygen(path: Path) -> None:
    subprocess.run(["ssh-keygen", "-q", "-t", "ed25519", "-N", "", "-f", str(path)], check=True)


class _Sshd:
    """一次性本机 sshd 进程（127.0.0.1 + 临时密钥）。"""

    def __init__(self, workdir: Path, name: str, extra: list[str], client_key: Path | None = None):
        self.workdir = workdir
        self.port = free_port()
        keydir = workdir / f"keys-{name}"
        keydir.mkdir(parents=True, exist_ok=True)
        zdot = workdir / f"zdot-{name}"
        zdot.mkdir(exist_ok=True)
        (zdot / ".zshrc").write_text("PS1='plain%# '\n")
        (zdot / ".zshenv").write_text("")
        keygen(keydir / "host")
        if client_key is None:
            keygen(keydir / "client")
            client_key = keydir / "client"
        self.client_key = client_key
        shutil.copy(f"{client_key}.pub", keydir / "authorized_keys")
        os.chmod(keydir / "authorized_keys", 0o600)
        self.config = workdir / f"sshd_config-{name}"
        self.config.write_text(
            "\n".join(
                [
                    f"Port {self.port}",
                    "ListenAddress 127.0.0.1",
                    f"HostKey {keydir / 'host'}",
                    f"AuthorizedKeysFile {keydir / 'authorized_keys'}",
                    "PubkeyAuthentication yes",
                    "PasswordAuthentication no",
                    "KbdInteractiveAuthentication no",
                    "UsePAM no",
                    "StrictModes no",
                    "LogLevel ERROR",
                    f"PidFile {workdir / f'sshd-{name}.pid'}",
                    f"SetEnv ZDOTDIR={zdot}",
                    "PrintMotd no",
                    "PermitUserEnvironment no",
                    *extra,
                ]
            )
            + "\n"
        )
        self.proc = subprocess.Popen(
            [SSHD, "-D", "-e", "-f", str(self.config)],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.PIPE,
        )
        wait_port(self.port)

    def close(self) -> None:
        if self.proc.poll() is None:
            self.proc.send_signal(signal.SIGTERM)
            try:
                self.proc.wait(timeout=5)
            except subprocess.TimeoutExpired:
                self.proc.kill()
                self.proc.wait(timeout=5)


class PlainSshd(_Sshd):
    """没有 ForceCommand 的普通 OpenSSH（回归基线：hook 必须能装上）。"""

    def __init__(self, workdir: Path, name: str = "plain"):
        super().__init__(workdir, name, [])

    def __enter__(self) -> "PlainSshd":
        return self

    def __exit__(self, *_exc) -> None:
        self.close()


class BastionSshd:
    """ForceCommand 菜单 sshd；`target="ssh"` 时额外起一个普通 sshd 当目标机。"""

    def __init__(
        self,
        workdir: Path,
        form: str = "A",
        exec_mode: str = "shell",
        login_shell: str = "bash",
        target: str = "shell",
        on_exit: str | None = None,
    ):
        assert form in FORMS and exec_mode in EXEC_MODES
        self.workdir = Path(workdir)
        self.workdir.mkdir(parents=True, exist_ok=True)
        self.form = form
        self.exec_mode = exec_mode
        self.log_path = self.workdir / "events.jsonl"
        self.log_path.write_text("")
        self.target_sshd: PlainSshd | None = None
        command = [
            sys.executable, str(Path(__file__).resolve()), "menu",
            "--form", form, "--exec-mode", exec_mode, "--login-shell", login_shell,
            "--workdir", str(self.workdir), "--log", str(self.log_path), "--target", target,
        ]
        if on_exit:
            command += ["--on-exit", on_exit]
        if target == "ssh":
            self.target_sshd = PlainSshd(self.workdir, "target")
            command += ["--target-port", str(self.target_sshd.port), "--target-key", str(self.target_sshd.client_key)]
        self.sshd = _Sshd(self.workdir, "bastion", [f"ForceCommand {' '.join(command)}"])
        self.port = self.sshd.port
        self.client_key = self.sshd.client_key

    def events(self) -> list[dict]:
        events: list[dict] = []
        try:
            for line in self.log_path.read_text(encoding="utf-8").splitlines():
                if line.strip():
                    events.append(json.loads(line))
        except OSError:
            pass
        return events

    def close(self) -> None:
        self.sshd.close()
        if self.target_sshd:
            self.target_sshd.close()

    def __enter__(self) -> "BastionSshd":
        return self

    def __exit__(self, *_exc) -> None:
        self.close()


# ---------------------------------------------------------------------------
# CLI
# ---------------------------------------------------------------------------


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = parser.add_subparsers(dest="cmd", required=True)
    serve = sub.add_parser("serve", help="起一个一次性模拟堡垒机 sshd 并保持运行（Ctrl-C 退出）")
    serve.add_argument("--form", choices=FORMS, default="A")
    serve.add_argument("--exec-mode", choices=EXEC_MODES, default="shell")
    serve.add_argument("--login-shell", choices=("bash", "zsh"), default="bash")
    serve.add_argument("--target", choices=("shell", "ssh"), default="shell")
    serve.add_argument("--on-exit", choices=("menu", "close"))
    serve.add_argument("--workdir", default=None)
    menu = sub.add_parser("menu", help="（内部）sshd ForceCommand 入口")
    menu.add_argument("--form", choices=FORMS, required=True)
    menu.add_argument("--exec-mode", choices=EXEC_MODES, required=True)
    menu.add_argument("--login-shell", choices=("bash", "zsh"), default="bash")
    menu.add_argument("--workdir", required=True)
    menu.add_argument("--log", default=None)
    menu.add_argument("--target", choices=("shell", "ssh"), default="shell")
    menu.add_argument("--target-port", type=int, default=0)
    menu.add_argument("--target-key", default="")
    menu.add_argument("--on-exit", choices=("menu", "close"), default=None)
    return parser


def main() -> int:
    args = build_parser().parse_args()
    if args.cmd == "menu":
        return menu_main(args)
    workdir = Path(args.workdir or tempfile.mkdtemp(prefix="bastion-sim-", dir="/tmp"))
    with BastionSshd(
        workdir, form=args.form, exec_mode=args.exec_mode, login_shell=args.login_shell,
        target=args.target, on_exit=args.on_exit,
    ) as sim:
        print(f"模拟堡垒机已启动 form={args.form} exec={args.exec_mode}")
        print(f"  ssh -tt -i {sim.client_key} -p {sim.port} -o StrictHostKeyChecking=no "
              f"-o UserKnownHostsFile=/dev/null -o IdentitiesOnly=yes 127.0.0.1")
        print(f"  事件日志: {sim.log_path}")
        try:
            signal.pause()
        except KeyboardInterrupt:
            pass
    return 0


if __name__ == "__main__":
    sys.exit(main())
