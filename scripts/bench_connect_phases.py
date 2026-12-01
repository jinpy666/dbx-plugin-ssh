#!/usr/bin/env python3
"""连接耗时分解基准（#326「SSH 建立连接很慢」）。

起一个一次性本机 sshd（仅 127.0.0.1 + 临时密钥，不碰真实凭据/真实 ~/.ssh），
可选在前面挂 latency_proxy.py 模拟广域网 RTT，对 sidecar 的 `ssh/session/open`
重复测量，打印每个阶段耗时（sidecar 自己的 `connectTimings`，经
`ssh/sessions/list` 读取）以及客户端视角的「open 返回」「首个终端帧」时刻。

典型用法：
    python3 scripts/bench_connect_phases.py --runs 5
    python3 scripts/bench_connect_phases.py --runs 5 --delay-ms 50      # RTT≈100ms
    python3 scripts/bench_connect_phases.py --runs 5 --rc-delay 0.5     # 登录 shell 启动慢 0.5s
    DBX_PLUGIN_SIDECAR=.target/release/dbx-plugin-ssh python3 scripts/bench_connect_phases.py

依赖：系统 /usr/sbin/sshd、ssh-keygen、zsh（找不到则 SKIP exit 0）。
"""

from __future__ import annotations

import argparse
import json
import os
import shutil
import signal
import socket
import statistics
import subprocess
import sys
import tempfile
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))
from sidecar_client import SidecarClient, lifecycle_params  # noqa: E402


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


class LocalSshd:
    def __init__(self, workdir: Path, rc_delay: float, shell: str):
        self.workdir = workdir
        self.port = free_port()
        keydir = workdir / "keys"
        keydir.mkdir()
        zdot = workdir / "zdot"
        zdot.mkdir()
        # 受控的登录 shell：固定提示符，可选人为延迟模拟慢 rc。
        delay = f"sleep {rc_delay}\n" if rc_delay > 0 else ""
        (zdot / ".zshrc").write_text(delay + "PS1='bench%# '\n")
        (zdot / ".zshenv").write_text("")
        subprocess.run(["ssh-keygen", "-q", "-t", "ed25519", "-N", "", "-f", str(keydir / "host")], check=True)
        subprocess.run(["ssh-keygen", "-q", "-t", "ed25519", "-N", "", "-f", str(keydir / "client")], check=True)
        shutil.copy(keydir / "client.pub", keydir / "authorized_keys")
        os.chmod(keydir / "authorized_keys", 0o600)
        self.client_key = keydir / "client"
        config = workdir / "sshd_config"
        config.write_text(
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
                    f"PidFile {workdir / 'sshd.pid'}",
                    f"SetEnv ZDOTDIR={zdot}",
                    "PrintMotd no",
                    "PermitUserEnvironment no",
                ]
            )
            + "\n"
        )
        self.proc = subprocess.Popen(
            ["/usr/sbin/sshd", "-D", "-e", "-f", str(config)],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.PIPE,
        )
        wait_port(self.port)

    def close(self) -> None:
        self.proc.send_signal(signal.SIGTERM)
        try:
            self.proc.wait(timeout=5)
        except subprocess.TimeoutExpired:
            self.proc.kill()


def auto_accept(event: dict) -> dict | None:
    if event.get("method") != "connection/challenge":
        return None
    params = event.get("params", {}).get("params") or event.get("params", {})
    if "challengeId" not in params:
        return None
    return {
        "method": "ssh/host-key/resolve",
        "params": {
            "challengeId": params.get("challengeId"),
            "operationId": params.get("operationId"),
            "accept": True,
            "remember": True,
        },
    }


def run_once(port: int, key_path: Path, index: int, quiet_secs: float, data_dir: Path) -> dict:
    client = SidecarClient.start(data_dir=str(data_dir))
    stamps: list[tuple[float, str, int]] = []
    prompt_at: list[float] = []
    original = client._read_frame

    def timed_read(deadline):
        kind, payload = original(deadline)
        now = time.monotonic()
        stamps.append((now, "bin" if kind == 1 else "json", len(payload)))
        if kind == 1 and b"bench%" in payload and not prompt_at:
            prompt_at.append(now)
        return kind, payload

    client._read_frame = timed_read  # type: ignore[method-assign]
    try:
        client.initialize()
        conn_id = f"bench-{index}"
        connection = {
            "id": conn_id,
            "name": "bench",
            "db_type": "ssh",
            "host": "127.0.0.1",
            "port": port,
            "username": os.environ.get("USER", "user"),
            "external_config": {"authentication": "private-key", "private_key_path": str(key_path)},
        }
        client.request("connection/connect", lifecycle_params(connection))
        t0 = time.monotonic()
        client.request(
            "ssh/session/open",
            {"connectionId": conn_id, "workbenchId": f"wb-{index}", "cols": 120, "rows": 30},
            timeout=60,
            on_event=auto_accept,
        )
        t_open = time.monotonic() - t0
        # 继续收帧直到静默，抓首个终端输出帧的客户端时刻。
        end_quiet = time.monotonic() + quiet_secs
        while time.monotonic() < end_quiet:
            client.timeout = 0.3
            try:
                client._pump(None)
                end_quiet = time.monotonic() + quiet_secs
            except Exception:
                pass
        first_bin = next((at for at, kind, _ in stamps if kind == "bin" and at >= t0), None)
        listing = client.request("ssh/sessions/list")
        rows = listing.get("sessions", [])
        timings = rows[0].get("connectTimings", []) if rows else []
        return {
            "open_ms": t_open * 1000,
            "first_frame_ms": (first_bin - t0) * 1000 if first_bin else None,
            "prompt_ms": (prompt_at[0] - t0) * 1000 if prompt_at else None,
            "phases": timings,
        }
    finally:
        client.close()


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--runs", type=int, default=5)
    parser.add_argument("--delay-ms", type=float, default=0.0, help="单向延迟，RTT≈2x（走 latency_proxy.py）")
    parser.add_argument("--rc-delay", type=float, default=0.0, help="登录 shell rc 人为延迟（秒）")
    parser.add_argument("--quiet", type=float, default=1.0, help="首个 open 之后的静默等待（秒）")
    parser.add_argument("--json", action="store_true")
    args = parser.parse_args()

    if not Path("/usr/sbin/sshd").exists() or not shutil.which("ssh-keygen") or not shutil.which("zsh"):
        print("SKIP: 需要 /usr/sbin/sshd、ssh-keygen 与 zsh")
        return

    workdir = Path(tempfile.mkdtemp(prefix="dbx-bench-ssh-"))
    sshd = None
    proxy = None
    try:
        sshd = LocalSshd(workdir, args.rc_delay, "zsh")
        port = sshd.port
        if args.delay_ms > 0:
            proxy_port = free_port()
            proxy = subprocess.Popen(
                [
                    sys.executable,
                    str(Path(__file__).parent / "latency_proxy.py"),
                    "--listen",
                    str(proxy_port),
                    "--target-port",
                    str(sshd.port),
                    "--delay-ms",
                    str(args.delay_ms),
                ],
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
            )
            wait_port(proxy_port)
            port = proxy_port
        results = []
        for index in range(args.runs):
            data_dir = workdir / f"data-{index}"
            data_dir.mkdir()
            results.append(run_once(port, sshd.client_key, index, args.quiet, data_dir))
        if args.json:
            print(json.dumps(results, ensure_ascii=False))
            return
        names: list[str] = []
        for result in results:
            for phase in result["phases"]:
                if phase["name"] not in names:
                    names.append(phase["name"])
        print(f"runs={len(results)} delay_ms(one-way)={args.delay_ms} rc_delay={args.rc_delay}s")
        print(f"{'phase':28} {'median took':>12} {'median at':>10}")
        for name in names:
            took = [p["tookMs"] for r in results for p in r["phases"] if p["name"] == name]
            at = [p["atMs"] for r in results for p in r["phases"] if p["name"] == name]
            print(f"{name:28} {statistics.median(took):>12.0f} {statistics.median(at):>10.0f}")
        print(f"{'client: open returned':28} {'':>12} {statistics.median(r['open_ms'] for r in results):>10.0f}")
        firsts = [r["first_frame_ms"] for r in results if r["first_frame_ms"] is not None]
        if firsts:
            print(f"{'client: first terminal frame':28} {'':>12} {statistics.median(firsts):>10.0f}")
        prompts = [r["prompt_ms"] for r in results if r["prompt_ms"] is not None]
        if prompts:
            print(f"{'client: PROMPT VISIBLE':28} {'':>12} {statistics.median(prompts):>10.0f}")
    finally:
        if proxy:
            proxy.terminate()
        if sshd:
            sshd.close()
        shutil.rmtree(workdir, ignore_errors=True)


if __name__ == "__main__":
    main()
