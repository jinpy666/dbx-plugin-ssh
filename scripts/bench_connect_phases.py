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
    # A/B 对照（两个二进制逐轮交替，抵消系统漂移）+ 往返数归属（代理抓包分「飞行」）
    python3 scripts/bench_connect_phases.py --runs 9 --delay-ms 50 \\
        --sidecar .target/release/dbx-plugin-ssh --compare-sidecar /tmp/sidecar-main
    python3 scripts/bench_connect_phases.py --runs 1 --delay-ms 50 --flights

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


# 仅用于一次性本机 sshd 的临时密钥，不是任何真实口令。
BENCH_PASSPHRASE = "bench-passphrase-not-real"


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
        # 口令加密的同一把密钥（OpenSSH 默认 KDF：bcrypt 16 轮），供 --encrypted-key 场景：
        # 解码是纯 CPU 工作，用来衡量能否与网络往返重叠。
        self.encrypted_key = keydir / "client-enc"
        shutil.copy(self.client_key, self.encrypted_key)
        os.chmod(self.encrypted_key, 0o600)
        subprocess.run(
            ["ssh-keygen", "-q", "-p", "-a", "16", "-P", "", "-N", BENCH_PASSPHRASE, "-f", str(self.encrypted_key)],
            check=True,
            stdout=subprocess.DEVNULL,
        )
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


def run_once(
    port: int,
    key_path: Path,
    index: int,
    quiet_secs: float,
    data_dir: Path,
    binary: str | None = None,
    passphrase: str | None = None,
) -> dict:
    client = SidecarClient.start(binary=binary, data_dir=str(data_dir))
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
        if passphrase:
            connection["connection_secrets"] = {"private_key_passphrase": passphrase}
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
            "t0": t0,
            "t_end": time.monotonic(),
            "open_ms": t_open * 1000,
            "first_frame_ms": (first_bin - t0) * 1000 if first_bin else None,
            "prompt_ms": (prompt_at[0] - t0) * 1000 if prompt_at else None,
            "phases": timings,
        }
    finally:
        client.close()


def summarize(results: list[dict]) -> dict[str, float | None]:
    """把多轮结果压成「名称 -> 中位数 ms」，供并排对照。"""

    def med(values: list[float]) -> float | None:
        return statistics.median(values) if values else None

    def phase_at(name: str) -> float | None:
        return med([p["atMs"] for r in results for p in r["phases"] if p["name"] == name])

    def phase_took(name: str) -> float | None:
        return med([p["tookMs"] for r in results for p in r["phases"] if p["name"] == name])

    return {
        "tcp_kex_hostkey took": phase_took("tcp_kex_hostkey"),
        "auth_none_probe took": phase_took("auth_none_probe"),
        "auth_key_decode took": phase_took("auth_key_decode"),
        "auth took": phase_took("auth"),
        "channel_open at": phase_at("channel_open"),
        "shell_detect_done at": phase_at("shell_detect_done"),
        "first_remote_output at": phase_at("first_remote_output"),
        "first_terminal_publish at": phase_at("first_terminal_publish"),
        "client: open returned": med([r["open_ms"] for r in results]),
        "client: first terminal frame": med([r["first_frame_ms"] for r in results if r["first_frame_ms"]]),
        "client: PROMPT VISIBLE": med([r["prompt_ms"] for r in results if r["prompt_ms"]]),
    }


def key_args(args: argparse.Namespace, sshd: "LocalSshd") -> tuple[Path, str | None]:
    if args.encrypted_key:
        return sshd.encrypted_key, BENCH_PASSPHRASE
    return sshd.client_key, None


def run_compare(args: argparse.Namespace, port: int, sshd: "LocalSshd", workdir: Path) -> None:
    """A/B：两个二进制逐轮交替跑，同一 sshd/代理，抵消系统漂移。"""
    binaries = {"A(sidecar)": args.sidecar, "B(compare)": args.compare_sidecar}
    results: dict[str, list[dict]] = {label: [] for label in binaries}
    for index in range(args.runs):
        for label, binary in binaries.items():
            data_dir = workdir / f"data-{label[0]}-{index}"
            data_dir.mkdir()
            key_path, passphrase = key_args(args, sshd)
            results[label].append(run_once(port, key_path, index, args.quiet, data_dir, binary, passphrase))
    if args.json:
        print(json.dumps({k: [{x: y for x, y in r.items() if x not in ("t0", "t_end")} for r in v]
                          for k, v in results.items()}, ensure_ascii=False))
        return
    summaries = {label: summarize(rows) for label, rows in results.items()}
    print(f"runs={args.runs} rtt~{args.delay_ms * 2:.0f}ms rc_delay={args.rc_delay}s")
    print(f"A = {args.sidecar}")
    print(f"B = {args.compare_sidecar}")
    print(f"{'metric (median ms)':30} {'A':>10} {'B':>10} {'A-B':>10}")
    for key in summaries["A(sidecar)"]:
        a, b = summaries["A(sidecar)"][key], summaries["B(compare)"][key]
        fmt = lambda v: f"{v:>10.0f}" if v is not None else f"{'-':>10}"  # noqa: E731
        diff = f"{a - b:>+10.0f}" if a is not None and b is not None else f"{'':>10}"
        print(f"{key:30} {fmt(a)} {fmt(b)} {diff}")


def print_flights(trace_path: Path, results: list[dict], rtt_ms: float) -> None:
    """把代理抓到的数据块按连接、方向合并成「飞行」，估算每段耗掉多少个往返。"""
    if not trace_path.exists():
        print("flights: 没有抓到数据（代理未启用 --trace）")
        return
    rows = [json.loads(line) for line in trace_path.read_text().splitlines() if line.strip()]
    for index, result in enumerate(results):
        window = [r for r in rows if result["t0"] - 0.5 <= r["t"] <= result["t_end"]]
        conns = sorted({r["conn"] for r in window})
        for conn in conns:
            chunks = [r for r in window if r["conn"] == conn]
            if not chunks:
                continue
            base = chunks[0]["t"]
            flights: list[list] = []
            for chunk in chunks:
                last = flights[-1] if flights else None
                if last and last[0] == chunk["dir"] and (chunk["t"] - last[2]) * 1000 < 0.5 * rtt_ms:
                    last[2] = chunk["t"]
                    last[3] += chunk["n"]
                else:
                    flights.append([chunk["dir"], chunk["t"], chunk["t"], chunk["n"]])
            print(f"-- run {index} conn {conn}: {len(flights)} flights, "
                  f"client->server {sum(1 for f in flights if f[0] == 'c2s')}")
            for number, (direction, start, _end, size) in enumerate(flights):
                print(f"   #{number:<2} {direction} +{(start - base) * 1000:7.0f}ms  {size:6d}B")


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--runs", type=int, default=5)
    parser.add_argument("--delay-ms", type=float, default=0.0, help="单向延迟，RTT≈2x（走 latency_proxy.py）")
    parser.add_argument("--rc-delay", type=float, default=0.0, help="登录 shell rc 人为延迟（秒）")
    parser.add_argument("--quiet", type=float, default=1.0, help="首个 open 之后的静默等待（秒）")
    parser.add_argument("--json", action="store_true")
    parser.add_argument("--sidecar", default=None, help="被测 sidecar 二进制（默认 DBX_PLUGIN_SIDECAR / 已安装版本）")
    parser.add_argument("--compare-sidecar", default=None,
                        help="对照二进制（如 main 编译产物）；与 --sidecar 逐轮交替运行并并排打印中位数")
    parser.add_argument("--encrypted-key", action="store_true",
                        help="用口令加密的私钥（口令存在连接密钥里）登录，观察 auth_key_decode 阶段")
    parser.add_argument("--flights", action="store_true",
                        help="经代理抓包，把每次连接的往返「飞行」打印出来（需要 --delay-ms > 0），用于归属 RTT")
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
        trace_path = workdir / "proxy-trace.jsonl"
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
                ]
                + (["--trace", str(trace_path)] if args.flights else []),
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
            )
            wait_port(proxy_port)
            port = proxy_port
        if args.compare_sidecar:
            run_compare(args, port, sshd, workdir)
            return
        results = []
        for index in range(args.runs):
            data_dir = workdir / f"data-{index}"
            data_dir.mkdir()
            key_path, passphrase = key_args(args, sshd)
            results.append(run_once(port, key_path, index, args.quiet, data_dir, args.sidecar, passphrase))
        if args.flights and args.delay_ms > 0:
            print_flights(trace_path, results, args.delay_ms * 2)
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
