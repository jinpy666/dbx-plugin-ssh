#!/usr/bin/env python3
"""TCP delay proxy for SFTP throughput experiments (no tc/netem needed).

Forwards 127.0.0.1:<listen> to <host>:<port> and holds every chunk for
`--delay-ms` in each direction, so the round-trip time seen by the client is
about 2 x delay. Bandwidth is untouched: chunks are queued with a release
timestamp and flushed in order, so the link behaves like a long fat pipe
(the regime where SSH channel-window limits show up).

Usage:
    python3 scripts/latency_proxy.py --listen 2223 --target-port 2222 --delay-ms 25
    python3 scripts/perf_baseline_test.py --port 2223 --mb 50   # ~50 ms RTT
"""

from __future__ import annotations

import argparse
import asyncio
import json
import time


async def pump(reader: asyncio.StreamReader, writer: asyncio.StreamWriter, delay: float,
               label: str = "", totals: dict[str, int] | None = None, rate: float = 0.0,
               trace=None) -> None:
    queue: asyncio.Queue[tuple[float, bytes] | None] = asyncio.Queue()

    async def drain() -> None:
        while True:
            item = await queue.get()
            if item is None:
                break
            release_at, data = item
            wait = release_at - time.monotonic()
            if wait > 0:
                await asyncio.sleep(wait)
            writer.write(data)
            if trace is not None and label == "s2c":
                # 客户端视角：服务端数据在「释放给客户端」这一刻才算到达。
                trace(label, len(data))
            if rate > 0:
                # Bottleneck link: the queue ahead of a reply is whatever the
                # sender's window let through, drained at `rate` bytes/s.
                await writer.drain()
                await asyncio.sleep(len(data) / rate)
            if totals is not None:
                totals[label] = totals.get(label, 0) + len(data)
            await writer.drain()

    drainer = asyncio.create_task(drain())
    try:
        while data := await reader.read(256 * 1024):
            if trace is not None and label == "c2s":
                trace(label, len(data))
            queue.put_nowait((time.monotonic() + delay, data))
    except (ConnectionError, asyncio.CancelledError):
        pass
    finally:
        queue.put_nowait(None)
        try:
            await drainer
        except (ConnectionError, asyncio.CancelledError):
            pass
        writer.close()


async def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--listen", type=int, default=2223)
    parser.add_argument("--target-host", default="127.0.0.1")
    parser.add_argument("--target-port", type=int, default=2222)
    parser.add_argument("--rate-mbps", type=float, default=0.0,
                        help="cap server->client bandwidth (MB/s); 0 = unlimited")
    parser.add_argument("--delay-ms", type=float, default=25.0, help="one-way delay per direction")
    parser.add_argument("--trace", default="",
                        help="把每个数据块（连接序号、方向、字节数、客户端视角的 monotonic 时刻）"
                             "以 JSON Lines 追加写入该文件，用于把往返数归属到连接阶段")
    args = parser.parse_args()
    delay = args.delay_ms / 1000.0
    trace_file = open(args.trace, "a", buffering=1) if args.trace else None
    conn_seq = 0

    async def handle(client_reader: asyncio.StreamReader, client_writer: asyncio.StreamWriter) -> None:
        nonlocal conn_seq
        conn_seq += 1
        conn_no = conn_seq

        def trace(direction: str, size: int) -> None:
            if trace_file is not None:
                trace_file.write(json.dumps(
                    {"conn": conn_no, "dir": direction, "n": size, "t": time.monotonic()}) + "\n")

        try:
            up_reader, up_writer = await asyncio.open_connection(args.target_host, args.target_port)
        except OSError:
            client_writer.close()
            return
        totals: dict[str, int] = {}
        await asyncio.gather(
            pump(client_reader, up_writer, delay, "c2s", totals, trace=trace),
            pump(up_reader, client_writer, delay, "s2c", totals, args.rate_mbps * 1_000_000,
                 trace=trace),
        )
        print(f"conn closed: client->server {totals.get('c2s', 0) / 1048576:.1f} MiB, "
              f"server->client {totals.get('s2c', 0) / 1048576:.1f} MiB", flush=True)

    server = await asyncio.start_server(handle, "127.0.0.1", args.listen)
    print(f"latency proxy 127.0.0.1:{args.listen} -> {args.target_host}:{args.target_port}, "
          f"one-way {args.delay_ms} ms (RTT ~{2 * args.delay_ms:.0f} ms)", flush=True)
    async with server:
        await server.serve_forever()


if __name__ == "__main__":
    try:
        asyncio.run(main())
    except KeyboardInterrupt:
        pass
