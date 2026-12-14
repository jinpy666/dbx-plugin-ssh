import { describe, expect, it, vi } from "vitest";
import * as Zmodem from "zmodem.js";
import type { Detection } from "zmodem.js";
import {
  HANDLER_ERROR_GRACE_MS,
  createZmodemDetectionFeeder,
  createZmodemSentry,
  decideZmodemDetection,
  mergeZmodemChunks,
  receiveZmodemSession,
  sanitizeZmodemFileName,
  sendZmodemFiles,
  validTransferOffset,
  type ZmodemSentryHandlers,
} from "./terminalZmodem";

function stubDetection(role: string) {
  return {
    get_session_role: () => role,
    deny: vi.fn(),
    confirm: vi.fn(),
  };
}

describe("zmodem detection decision", () => {
  it("confirms a send-role session while an upload is pending", () => {
    const decision = decideZmodemDetection(stubDetection("send"), true);
    expect(decision).toEqual({ action: "confirm", role: "send" });
  });

  it("confirms a receive-role session when downloads are allowed (sz auto-receive)", () => {
    const decision = decideZmodemDetection(stubDetection("receive"), false, true);
    expect(decision).toEqual({ action: "confirm", role: "receive" });
  });

  it("prompts instead of denying a send-role session with no pending files when peer-rz prompts are on (issue #171)", () => {
    // 经典 lrzsz rz：远端手敲 rz → 完整 hex ZRINIT → send 角色检测；无待传
    // 文件时不再立即 deny，改为提示用户 opt-in。
    expect(decideZmodemDetection(stubDetection("send"), false, true, { promptPeerRz: true })).toEqual({ action: "prompt-upload" });
    // 关闭提示恢复既有语义。
    expect(decideZmodemDetection(stubDetection("send"), false, true)).toEqual({ action: "deny", reason: "roleMismatch" });
    // 已有待传文件时提示开关不影响既有路径。
    expect(decideZmodemDetection(stubDetection("send"), true, true, { promptPeerRz: true })).toEqual({ action: "confirm", role: "send" });
  });

  it("denies a receive-role session while an upload is pending (upload owns the stream)", () => {
    const detection = stubDetection("receive");
    const decision = decideZmodemDetection(detection, true, true);
    expect(decision).toEqual({ action: "deny", reason: "uploadPending" });
    // The decision is pure; the caller must invoke deny() so the peer's sz
    // terminates via the abort sequence instead of hanging the wire.
    expect(detection.deny).not.toHaveBeenCalled();
  });

  it("denies a receive-role session when downloads are unavailable (trzsz owns the stream)", () => {
    expect(decideZmodemDetection(stubDetection("receive"), false, false)).toEqual({ action: "deny", reason: "roleMismatch" });
  });

  it("denies a send-role offer when nothing is queued locally (unrequested rz)", () => {
    const decision = decideZmodemDetection(stubDetection("send"), false);
    expect(decision).toEqual({ action: "deny", reason: "roleMismatch" });
  });

  it("classifies unrecognized roles against the same table", () => {
    // zmodem.js may surface roles other than the canonical send/receive pair
    // (e.g. "unknown" on a half-opened session, or differently cased text).
    // Only the exact canonical roles may ever be confirmed.
    expect(decideZmodemDetection(stubDetection("unknown"), true)).toEqual({ action: "deny", reason: "uploadPending" });
    expect(decideZmodemDetection(stubDetection("unknown"), false)).toEqual({ action: "deny", reason: "roleMismatch" });
    expect(decideZmodemDetection(stubDetection(""), true)).toEqual({ action: "deny", reason: "uploadPending" });
    expect(decideZmodemDetection(stubDetection("Send"), true)).toEqual({ action: "deny", reason: "uploadPending" });
  });
});

describe("sanitizeZmodemFileName (path-injection guard)", () => {
  it("strips POSIX and Windows path segments to the final basename", () => {
    expect(sanitizeZmodemFileName("../../etc/passwd")).toBe("passwd");
    expect(sanitizeZmodemFileName("..\\..\\windows\\system32\\evil.exe")).toBe("evil.exe");
    expect(sanitizeZmodemFileName("/tmp/report.pdf")).toBe("report.pdf");
    expect(sanitizeZmodemFileName("C:\\Users\\x\\data.csv")).toBe("data.csv");
    expect(sanitizeZmodemFileName("a/../b/../../c.txt")).toBe("c.txt");
  });

  it("falls back to a safe name for empty or traversal-only offers", () => {
    expect(sanitizeZmodemFileName("")).toBe("download");
    expect(sanitizeZmodemFileName("..")).toBe("download");
    expect(sanitizeZmodemFileName(".")).toBe("download");
    expect(sanitizeZmodemFileName("///")).toBe("download");
  });

  it("removes control characters and Windows-illegal glyphs", () => {
    expect(sanitizeZmodemFileName("a\u0000b\u001fc.txt")).toBe("abc.txt");
    expect(sanitizeZmodemFileName('a<b>c:d"e|f?g*h.txt')).toBe("a_b_c_d_e_f_g_h.txt");
    expect(sanitizeZmodemFileName("name\u007f.txt")).toBe("name.txt");
  });

  it("neutralizes Windows reserved device names and trailing dots/spaces", () => {
    expect(sanitizeZmodemFileName("con")).toBe("_con");
    expect(sanitizeZmodemFileName("con.txt")).toBe("_con.txt");
    expect(sanitizeZmodemFileName("COM1.tar.gz")).toBe("_COM1.tar.gz");
    expect(sanitizeZmodemFileName("name. ")).toBe("name");
    expect(sanitizeZmodemFileName("normal-name_1.0.tar.bz2")).toBe("normal-name_1.0.tar.bz2");
  });

  it("caps pathological lengths while keeping the result usable", () => {
    const long = `${"a".repeat(500)}.bin`;
    const sanitized = sanitizeZmodemFileName(long);
    expect(sanitized.length).toBeLessThanOrEqual(180);
    expect(sanitized.startsWith("aaa")).toBe(true);
    expect(sanitized).not.toBe("download");
  });
});

describe("receiveZmodemSession", () => {
  function stubSession() {
    const handlers = new Map<string, (...args: never[]) => void>();
    return {
      on: vi.fn((event: string, callback: (...args: never[]) => void) => {
        handlers.set(event, callback);
        return undefined;
      }),
      has_ended: () => false,
      start: vi.fn(() => Promise.resolve()),
      emit: (event: string, ...args: never[]) => handlers.get(event)?.(...args),
    };
  }

  it("starts the session: the ZRINIT invite is emitted by start(), not confirm()", async () => {
    // zmodem.js's Receive.start() is what sends the opening ZRINIT; a receive
    // session that is only confirm()ed stays silent and the remote sz times
    // out. Regression guard for the skipped-start bug found against real
    // lrzsz in the docker smoke.
    const session = stubSession();
    receiveZmodemSession(session as never, vi.fn());
    expect(session.start).toHaveBeenCalledTimes(1);
  });

  it("resolves once the session ends and forwards offers to the handler", async () => {
    const session = stubSession();
    const onOffer = vi.fn();
    const done = receiveZmodemSession(session as never, onOffer);
    session.emit("offer", { get_details: () => ({ name: "x" }) } as never);
    await Promise.resolve();
    expect(onOffer).toHaveBeenCalledTimes(1);
    session.emit("session_end");
    await expect(done).resolves.toEqual({});
  });

  it("keeps the wire open when an offer handler throws, then resolves with the error at session_end (issue #361)", async () => {
    // 处理器一失败就结算，调用方会立刻中止会话：对端随后的 ZFIN（或在途
    // 数据）失去接管，被当成普通输出刷进终端。等对端自己收尾再把错误交出去。
    const session = stubSession();
    const done = receiveZmodemSession(session as never, () => {
      throw new Error("save failed");
    });
    session.emit("offer", {} as never);
    let settled = false;
    void done.then(() => {
      settled = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(settled).toBe(false);
    session.emit("session_end");
    await expect(done).resolves.toEqual({ error: expect.any(Error) });
  });

  it("releases a peer that never ends the session after a handler failure (grace timer)", async () => {
    vi.useFakeTimers();
    try {
      const session = stubSession();
      const done = receiveZmodemSession(session as never, () => {
        throw new Error("save failed");
      });
      session.emit("offer", {} as never);
      await vi.advanceTimersByTimeAsync(0);
      let settled = false;
      void done.then(() => {
        settled = true;
      });
      await vi.advanceTimersByTimeAsync(HANDLER_ERROR_GRACE_MS - 1);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await expect(done).resolves.toEqual({ error: expect.any(Error) });
    } finally {
      vi.useRealTimers();
    }
  });

  it("clears the grace timer once the session ends normally", async () => {
    vi.useFakeTimers();
    try {
      const session = stubSession();
      const done = receiveZmodemSession(session as never, () => {
        throw new Error("save failed");
      });
      session.emit("offer", {} as never);
      await vi.advanceTimersByTimeAsync(0);
      session.emit("session_end");
      await expect(done).resolves.toEqual({ error: expect.any(Error) });
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("resolves immediately for a session that already ended", async () => {
    const session = stubSession();
    session.has_ended = () => true;
    await expect(receiveZmodemSession(session as never, vi.fn())).resolves.toEqual({});
  });

  it("waits for the in-flight offer handler before settling session_end (issue #336)", async () => {
    // sz 传完最后一块后 ZFIN/"OO" 两轮往返就触发 session_end，而落盘保存
    // （同步 base64 + local/saveFile IPC）还在途。结算若不等处理器，
    // useZmodem 的完成回调会在 savedFileCount 仍为 0 时读数——进度走完、
    // 文件落盘，但成功提示/自动定位目录被静默跳过（issue #336）。
    const session = stubSession();
    let releaseHandler!: () => void;
    const onOffer = vi.fn(() => new Promise<void>((resolve) => {
      releaseHandler = resolve;
    }));
    const done = receiveZmodemSession(session as never, onOffer);
    session.emit("offer", {} as never);
    await vi.waitFor(() => expect(onOffer).toHaveBeenCalledTimes(1));
    session.emit("session_end");
    let settled = false;
    void done.then(() => {
      settled = true;
    });
    // 处理器未结算前，session_end 不得兑现（旧实现此时已 settle）。
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(settled).toBe(false);
    releaseHandler();
    await expect(done).resolves.toEqual({});
  });

  it("resolves with the handler error when a handler rejects after session_end", async () => {
    const session = stubSession();
    let rejectHandler!: (cause: Error) => void;
    const onOffer = vi.fn(() => new Promise<void>((_resolve, reject) => {
      rejectHandler = reject;
    }));
    const done = receiveZmodemSession(session as never, onOffer);
    session.emit("offer", {} as never);
    await vi.waitFor(() => expect(onOffer).toHaveBeenCalledTimes(1));
    session.emit("session_end");
    rejectHandler(new Error("late save failure"));
    await expect(done).resolves.toEqual({ error: expect.any(Error) });
  });
});

describe("mergeZmodemChunks", () => {
  it("concatenates spooled chunks byte-exactly and handles empty spools", () => {
    const merged = mergeZmodemChunks([new Uint8Array([1, 2]), new Uint8Array([]), new Uint8Array([3, 4, 5])]);
    expect([...merged]).toEqual([1, 2, 3, 4, 5]);
    expect(mergeZmodemChunks([]).byteLength).toBe(0);
  });
});

describe("validTransferOffset clamping", () => {
  it("accepts in-range offsets and clamps adversarial values to zero", () => {
    expect(validTransferOffset({ get_offset: () => 4096 } as never, 8192)).toBe(4096);
    expect(validTransferOffset({ get_offset: () => 0 } as never, 8192)).toBe(0);
    // Negative offsets (hostile/corrupt peer) never underflow the resume base.
    expect(validTransferOffset({ get_offset: () => -1 } as never, 8192)).toBe(0);
    // Offsets beyond the file size would hang the chunk loop forever.
    expect(validTransferOffset({ get_offset: () => 9000 } as never, 8192)).toBe(0);
    expect(validTransferOffset({ get_offset: () => Number.NaN } as never, 8192)).toBe(0);
    expect(validTransferOffset({ get_offset: () => Number.POSITIVE_INFINITY } as never, 8192)).toBe(0);
  });
});

describe("createZmodemSentry", () => {
  it("returns a usable sentry wired to the caller's handlers", () => {
    const handlers: ZmodemSentryHandlers = {
      send: vi.fn(),
      toTerminal: vi.fn(),
      onDetect: vi.fn(),
      onRetract: vi.fn(),
    };
    const sentry = createZmodemSentry(handlers);
    expect(sentry).toBeDefined();
  });
});

describe("sendZmodemFiles", () => {
  it("rejects when the session is aborted mid-transfer", async () => {
    // The abort check fires inside the chunk loop, i.e. only after the peer
    // accepted the offer: a rejected offer skips the file instead.
    const transfer = {
      get_offset: () => 0,
      send: vi.fn(),
      end: vi.fn().mockResolvedValue(undefined),
    };
    const session = {
      aborted: () => true,
      send_offer: vi.fn().mockResolvedValue(transfer),
      close: vi.fn().mockResolvedValue(undefined),
    } as never;
    const file = new File([new Uint8Array(8)], "a.bin");
    await expect(sendZmodemFiles(session, [file])).rejects.toThrow("ZMODEM session aborted");
  });

  it("skips a file whose offer was rejected and still closes the session", async () => {
    const session = {
      aborted: () => false,
      send_offer: vi.fn().mockResolvedValue(null),
      close: vi.fn().mockResolvedValue(undefined),
    } as never;
    const file = new File([new Uint8Array(4)], "b.bin");
    await sendZmodemFiles(session, [file]);
    expect((session as { close: ReturnType<typeof vi.fn> }).close).toHaveBeenCalledTimes(1);
  });
});


// —— 经典 lrzsz rz 握手检测（issue #171）——
// lrzsz 的首个 ZMODEM 帧恒为 hex 形态（`**` + CAN + 'B' + hex 帧体 + hex CRC16）；
// zmodem.js 的 sentry 以 COMMON_ZM_HEX_START（`**\x18B0`）作门槛后走完整
// 帧解析 + CRC 校验——这里用真实帧字节验证检测分界。

/** CRC-16/CCITT-FALSE（ZMODEM 帧校验：poly 0x1021、init 0、非反射——与
 *  zmodem.js zcrc.js 同款）。 */
function zmodemCrc16(bytes: readonly number[]): number {
  let crc = 0;
  for (const byte of bytes) {
    crc ^= (byte & 0xff) << 8;
    for (let bit = 0; bit < 8; bit += 1) crc = crc & 0x8000 ? (crc << 1) ^ 0x1021 : crc << 1;
  }
  return crc & 0xffff;
}

/** 构造合法（或指定破坏 CRC 的）hex 首帧：type=ZRINIT(0x01)/ZRQINIT(0x00)。 */
function hexFirstFrame(type: number, corruptCrc = false): number[] {
  // 能力位（ZF3=0x03 = CANFDX|CANOVIO）：zmodem.js 的 Send 会话构造校验
  // 全双工/重叠 IO，缺位会直接 throw（lrzsz 真机帧亦带这两个能力位）。
  const raw = [type, 0x00, 0x00, 0x00, 0x03];
  let crc = zmodemCrc16(raw);
  if (corruptCrc) crc ^= 0xffff;
  // CRC 拆高/低两字节再转 hex（合成一个数字会丢前导零 → 奇数位 hex 解析 NaN）。
  const hex = [...raw, (crc >> 8) & 0xff, crc & 0xff].map((byte) => byte.toString(16).padStart(2, "0")).join("");
  const bytes: number[] = [0x2a, 0x2a, 0x18, 0x42]; // ** CAN B
  for (const char of hex) bytes.push(char.charCodeAt(0));
  // lrzsz 的 hex 帧以 CR LF 结尾（帧解析以此定界）。
  bytes.push(0x0d, 0x0a);
  return bytes;
}

describe("hex ZRINIT detection (classic lrzsz rz, issue #171)", () => {
  function makeSentry() {
    const onDetect = vi.fn();
    const handlers: ZmodemSentryHandlers = {
      send: vi.fn(),
      toTerminal: vi.fn(),
      onDetect,
      onRetract: vi.fn(),
    };
    return { onDetect, handlers, sentry: createZmodemSentry(handlers) };
  }

  it("detects a real lrzsz rz handshake (hex ZRINIT) as a send-role session", () => {
    const { onDetect, handlers, sentry } = makeSentry();
    // rz 打印横幅后紧跟 hex ZRINIT（同一帧切片内到达）。
    const banner = [...new TextEncoder().encode("rz\r\nrz waiting to receive.\r\n")];
    sentry.consume(new Uint8Array([...banner, ...hexFirstFrame(0x01)]).buffer);
    expect(handlers.onDetect).toHaveBeenCalledTimes(1);
    const detection = onDetect.mock.calls[0][0] as { get_session_role(): string };
    expect(detection.get_session_role()).toBe("send");
  });

  it("detects across fragmented chunks (header split over consecutive frames)", () => {
    const { handlers, sentry } = makeSentry();
    const frame = [...hexFirstFrame(0x01)];
    sentry.consume(new Uint8Array([0x2a, 0x2a, 0x18]).buffer);
    sentry.consume(new Uint8Array(frame.slice(3)).buffer);
    expect(handlers.onDetect).toHaveBeenCalledTimes(1);
  });

  it("does not detect a corrupted-CRC hex frame (宁漏勿误)", () => {
    const { handlers, sentry } = makeSentry();
    sentry.consume(new Uint8Array(hexFirstFrame(0x01, true)).buffer);
    expect(handlers.onDetect).not.toHaveBeenCalled();
  });

  it("does not detect ordinary text that merely contains the ** prefix", () => {
    const { handlers, sentry } = makeSentry();
    const text = [...new TextEncoder().encode("echo '**\x18B0' && ls -la\r\n** random hex 0123456789abcdef\r\n")];
    sentry.consume(new Uint8Array(text).buffer);
    expect(handlers.onDetect).not.toHaveBeenCalled();
  });

  it("keeps the sz direction working: hex ZRQINIT detects as a receive-role session", () => {
    const { onDetect, handlers, sentry } = makeSentry();
    sentry.consume(new Uint8Array(hexFirstFrame(0x00)).buffer);
    expect(handlers.onDetect).toHaveBeenCalledTimes(1);
    const detection = onDetect.mock.calls[0][0] as { get_session_role(): string };
    expect(detection.get_session_role()).toBe("receive");
  });
});

/**
 * 检测定界器（issue #307）：zmodem.js 的会话检测只在「hex 首帧恰为本次
 * consume burst 的末尾」时发出；#302 合帧后尾部杂字节跟在同一 burst 里会让
 * 该次检测永久丢失（首帧字节已从 sentry 缓存剔除、哨兵随之湮灭），远端 sz
 * 就再也收不到 ZRINIT——界面上既无进度也无完成反馈。定界器把完整 hex 首帧
 * 切成独立 burst，恢复逐帧时代的确定性。
 */
describe("createZmodemDetectionFeeder (merged-burst detection guard, issue #307)", () => {
  const BANNER = [...new TextEncoder().encode("sz waiting to send.\r\n")];
  const TRAILING = [...new TextEncoder().encode("background output\r\n")];

  function latin1(bytes: readonly number[] | Uint8Array): string {
    return Array.from(bytes, (byte) => String.fromCharCode(byte)).join("");
  }

  /** 真实接收路径：检测即确认（useZmodem 的 receive 分支同款）。
   *  `onFlush` 缺省时走「放行字节照喂 sentry」的兼容路径。 */
  function makeFeeder(options: { onFlush?: (data: Uint8Array) => void } = {}) {
    const onDetect = vi.fn((detection: { confirm(): unknown }) => detection.confirm());
    const toTerminal: string[] = [];
    // 按 isHexFrame=true 喂入的 burst（生产代码在此时段抑制回显，夹具照实记录）。
    const hexBursts: string[] = [];
    const sentry = createZmodemSentry({
      send: vi.fn(),
      toTerminal: (data) => toTerminal.push(latin1(data)),
      onDetect: onDetect as never,
      onRetract: vi.fn(),
    });
    const feeder = createZmodemDetectionFeeder(
      (chunk, isHexFrame) => {
        if (isHexFrame) hexBursts.push(latin1(chunk));
        sentry.consume(chunk.slice().buffer);
      },
      { onFlush: options.onFlush },
    );
    return { onDetect, toTerminal, hexBursts, feeder };
  }

  it("isolates a complete ZRQINIT header so detection survives merged trailing output", () => {
    const { onDetect, toTerminal, feeder } = makeFeeder();
    const merged = [...BANNER, ...hexFirstFrame(0x00), ...TRAILING];
    feeder.feed(new Uint8Array(merged));
    expect(onDetect).toHaveBeenCalledTimes(1);
    const detection = onDetect.mock.calls[0][0] as unknown as { get_session_role(): string };
    expect(detection.get_session_role()).toBe("receive");
    // 哨兵前的显示字节不受影响，照常上屏。
    expect(toTerminal.join("")).toContain("sz waiting to send.");
  });

  it("carries a sentinel split across feed boundaries and still detects", () => {
    const { onDetect, feeder } = makeFeeder();
    const header = hexFirstFrame(0x00);
    feeder.feed(new Uint8Array([...BANNER, 0x2a, 0x2a, 0x18]));
    expect(onDetect).not.toHaveBeenCalled();
    feeder.feed(new Uint8Array([0x42, ...header.slice(4), ...TRAILING]));
    expect(onDetect).toHaveBeenCalledTimes(1);
  });

  it("holds an incomplete header until the next feed completes it", () => {
    const { onDetect, feeder } = makeFeeder();
    const header = hexFirstFrame(0x00);
    feeder.feed(new Uint8Array([...BANNER, ...header.slice(0, 14)]));
    expect(onDetect).not.toHaveBeenCalled();
    feeder.feed(new Uint8Array([...header.slice(14), ...TRAILING]));
    expect(onDetect).toHaveBeenCalledTimes(1);
  });

  it("releases a false sentinel (broken shape) without stalling later output", () => {
    const { onDetect, toTerminal, feeder } = makeFeeder();
    // 文件直出等场景里的假哨兵：`**\x18B` 后不是合法 hex 头。
    const junk = [...new TextEncoder().encode("cat **\x18Bzz.. not a header\r\n")];
    feeder.feed(new Uint8Array(junk));
    expect(onDetect).not.toHaveBeenCalled();
    feeder.feed(new Uint8Array(TRAILING));
    // 假哨兵不得滞留字节：后续输出完整上屏。
    expect(toTerminal.join("")).toContain(latin1(TRAILING));
  });

  it("passes plain display bytes through untouched on the fast path", () => {
    const { onDetect, toTerminal, feeder } = makeFeeder();
    feeder.feed(new Uint8Array([...BANNER]));
    feeder.feed(new Uint8Array([...TRAILING]));
    expect(onDetect).not.toHaveBeenCalled();
    expect(toTerminal.join("")).toBe(latin1([...BANNER, ...TRAILING]));
  });

  // issue #361：完整 hex 帧是纯协议字节（检测用的 ZRQINIT、失会话后 sz 的
  // 收尾 ZFIN），zmodem.js 会把它们原样回送 to_terminal（截图 1 里常驻
  // 终端的 `**B08…`）。定界器标出该 burst，调用方据此抑制这段回显。
  it("marks isolated complete hex frames for echo suppression (issue #361)", () => {
    const bursts: Array<{ bytes: number[]; isHexFrame: boolean }> = [];
    const feeder = createZmodemDetectionFeeder((chunk, isHexFrame) => {
      bursts.push({ bytes: [...chunk], isHexFrame });
    });
    feeder.feed(new Uint8Array([...BANNER, ...hexFirstFrame(0x00), ...TRAILING]));
    expect(bursts[0]).toEqual({ bytes: BANNER, isHexFrame: false });
    expect(bursts[bursts.length - 1]).toEqual({ bytes: TRAILING, isHexFrame: false });
    expect(bursts.find((burst) => burst.isHexFrame)?.bytes).toEqual(hexFirstFrame(0x00));
  });

  it("marks shape-broken sentinel bytes as display, not hex frames (issue #361)", () => {
    const bursts: boolean[] = [];
    const feeder = createZmodemDetectionFeeder((_chunk, isHexFrame) => bursts.push(isHexFrame));
    feeder.feed(new Uint8Array([...new TextEncoder().encode("cat **\x18Bzz.. not a header\r\n")]));
    expect(bursts.every((flag) => !flag)).toBe(true);
  });

  // issue #365：交互命令行输入单个 `*`（或连续 `*`）时，远端回显的 `*` 末尾
  // 不得被哨兵前缀缓冲扣留等待下一帧——否则输入 `ls test*` 屏幕只看到 `ls test`，
  // 必须按回车或再敲更多字符才会把 `*` 吐出来。
  it("echoes a trailing single or double asterisk immediately without waiting for the next frame (issue #365)", () => {
    const { onDetect, toTerminal, feeder } = makeFeeder();
    feeder.feed(new Uint8Array([...new TextEncoder().encode("ls test")]));
    feeder.feed(new Uint8Array([...new TextEncoder().encode("*")]));
    expect(toTerminal.join("")).toBe("ls test*");
    expect(onDetect).not.toHaveBeenCalled();

    // 连续敲第二个、第三个 `*` 同样零延迟逐个上屏。
    feeder.feed(new Uint8Array([...new TextEncoder().encode("*")]));
    expect(toTerminal.join("")).toBe("ls test**");
    feeder.feed(new Uint8Array([...new TextEncoder().encode("*")]));
    expect(toTerminal.join("")).toBe("ls test***");
  });

  it("still detects ZRQINIT when split right after '*' or '**' with merged trailing output (issue #365 + #307)", () => {
    const header = hexFirstFrame(0x00);
    // 场景 1：在第一个 `*` 之后拆帧
    {
      const { onDetect, toTerminal, feeder } = makeFeeder();
      feeder.feed(new Uint8Array([...BANNER, 0x2a]));
      expect(onDetect).not.toHaveBeenCalled();
      feeder.feed(new Uint8Array([...header.slice(1), ...TRAILING]));
      expect(onDetect).toHaveBeenCalledTimes(1);
      expect(toTerminal.join("")).toContain("sz waiting to send.");
    }
    // 场景 2：在 `**` 之后拆帧（包括逐字节到达两个 `*`）
    {
      const { onDetect, toTerminal, feeder } = makeFeeder();
      feeder.feed(new Uint8Array([...BANNER, 0x2a]));
      feeder.feed(new Uint8Array([0x2a]));
      expect(onDetect).not.toHaveBeenCalled();
      feeder.feed(new Uint8Array([...header.slice(2), ...TRAILING]));
      expect(onDetect).toHaveBeenCalledTimes(1);
      expect(toTerminal.join("")).toContain("sz waiting to send.");
    }
    // 场景 3：`**` 后拆帧且下一帧只含 `\x18`，第三帧才送完剩余 header + TRAILING
    {
      const { onDetect, feeder } = makeFeeder();
      feeder.feed(new Uint8Array([...BANNER, 0x2a, 0x2a]));
      feeder.feed(new Uint8Array([0x18]));
      expect(onDetect).not.toHaveBeenCalled();
      feeder.feed(new Uint8Array([...header.slice(3), ...TRAILING]));
      expect(onDetect).toHaveBeenCalledTimes(1);
    }
  });

  it("flushes a dangling '**\\x18' control prefix after the hold timeout instead of stalling forever (issue #365)", () => {
    vi.useFakeTimers();
    try {
      const { onDetect, toTerminal, feeder } = makeFeeder();
      feeder.feed(new Uint8Array([...new TextEncoder().encode("raw **\x18")]));
      expect(toTerminal.join("")).toBe("raw ");
      vi.advanceTimersByTime(200);
      expect(toTerminal.join("")).toBe("raw **\x18");
      expect(onDetect).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  // issue #365 评审：150ms 兜底放行 `**\x18` 之后首帧余部才到（慢链路/分帧抖动）。
  // 放行不等于放弃——否则 sz 的整个传输静默丢失，终端只剩乱码。
  it("still detects ZRQINIT when its remainder arrives after the hold timeout flushed '**\\x18'", () => {
    vi.useFakeTimers();
    try {
      const header = hexFirstFrame(0x00);
      const { onDetect, toTerminal, hexBursts, feeder } = makeFeeder();
      feeder.feed(new Uint8Array([...BANNER, ...header.slice(0, 3)]));
      expect(toTerminal.join("")).toBe(latin1(BANNER));
      vi.advanceTimersByTime(200);
      expect(toTerminal.join("")).toBe(latin1([...BANNER, ...header.slice(0, 3)]));
      expect(onDetect).not.toHaveBeenCalled();
      feeder.feed(new Uint8Array([...header.slice(3), ...TRAILING]));
      expect(onDetect).toHaveBeenCalledTimes(1);
      // 放行过的前缀连同余部整帧恰好喂入一次（独占一个 hex burst）。
      expect(hexBursts).toEqual([latin1(header)]);
      expect(toTerminal.join("").startsWith(latin1([...BANNER, ...header.slice(0, 3)]))).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("detects a header completed after a longer partial frame was flushed, kept out of the sentry cache", () => {
    vi.useFakeTimers();
    try {
      const header = hexFirstFrame(0x00);
      const flushed: string[] = [];
      const { onDetect, hexBursts, feeder } = makeFeeder({ onFlush: (data) => flushed.push(latin1(data)) });
      feeder.feed(new Uint8Array([...BANNER, ...header.slice(0, header.length - 1)]));
      expect(flushed).toEqual([]);
      vi.advanceTimersByTime(200);
      expect(flushed).toEqual([latin1(header.slice(0, header.length - 1))]);
      expect(onDetect).not.toHaveBeenCalled();
      feeder.feed(new Uint8Array([header[header.length - 1], ...TRAILING]));
      expect(onDetect).toHaveBeenCalledTimes(1);
      expect(flushed).toHaveLength(1);
      expect(hexBursts).toEqual([latin1(header)]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("treats a flushed control prefix as plain text when later output is not a header", () => {
    vi.useFakeTimers();
    try {
      const { onDetect, toTerminal, feeder } = makeFeeder();
      feeder.feed(new Uint8Array([...new TextEncoder().encode("raw **\x18")]));
      vi.advanceTimersByTime(200);
      feeder.feed(new Uint8Array([...new TextEncoder().encode("Bzz.. not a header\r\n")]));
      expect(onDetect).not.toHaveBeenCalled();
      expect(toTerminal.join("")).toBe("raw **\x18Bzz.. not a header\r\n");

      // 放行后只到「B0」这种仍可能续成首帧的两字节：照旧短暂扣留、到时放行，不吞显示。
      const partial = makeFeeder();
      partial.feeder.feed(new Uint8Array([...new TextEncoder().encode("raw **\x18")]));
      vi.advanceTimersByTime(200);
      partial.feeder.feed(new Uint8Array([...new TextEncoder().encode("B0")]));
      expect(partial.toTerminal.join("")).toBe("raw **\x18");
      vi.advanceTimersByTime(200);
      expect(partial.toTerminal.join("")).toBe("raw **\x18B0");
      partial.feeder.feed(new Uint8Array([...new TextEncoder().encode("hello")]));
      expect(partial.onDetect).not.toHaveBeenCalled();
      expect(partial.toTerminal.join("")).toBe("raw **\x18B0hello");
    } finally {
      vi.useRealTimers();
    }
  });

  // 零延迟显示的已知取舍：拆帧点之前已上屏的 `**` 不会回擦（横幅出现前多一两个
  // 星号），其后的协议字节照常抑制回显。交互通配符不显示（#365）比这点残留重要。
  it("leaves the already-echoed asterisks on screen when a split header is detected afterwards", () => {
    const header = hexFirstFrame(0x00);
    const { onDetect, toTerminal, feeder } = makeFeeder();
    feeder.feed(new Uint8Array([...BANNER, 0x2a, 0x2a]));
    feeder.feed(new Uint8Array([...header.slice(2), ...TRAILING]));
    expect(onDetect).toHaveBeenCalledTimes(1);
    expect(toTerminal.join("").startsWith(latin1([...BANNER, 0x2a, 0x2a]))).toBe(true);
  });
});

/**
 * lrzsz 0.13.x ends the first data block after ZRPOS with ZCRCW (frame end +
 * ACK expected) and then sends a fresh ZDATA header for each later block.
 * zmodem.js 0.1.10 only ACKed non-frame-end subpackets and accepted a single
 * ZDATA header per file, so such senders deadlocked after the first block
 * (the receiver never sent ZACK and rejected the next ZDATA header). The
 * dependency carries a patch in frontend/patches; this pins that behavior.
 */
describe("zmodem.js ZCRCW block compatibility (lrzsz 0.13.x)", () => {
  function hexHeader(type: number, data: readonly number[] = [0, 0, 0, 0]): number[] {
    const body = [type, ...data];
    const hex = [...body, ...Zmodem.CRC.crc16(body)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
    return [0x2a, 0x2a, 0x18, 0x42, ...Array.from(hex, (char) => char.charCodeAt(0)), 0x0d, 0x0a];
  }

  function bin32Header(type: number, data: readonly number[] = [0, 0, 0, 0]): number[] {
    const body = [type, ...data];
    return [0x2a, 0x18, 0x43, ...body, ...Zmodem.CRC.crc32(body)];
  }

  /** Subpacket terminator: ZDLE ZCRCW + CRC32 over payload + frame-end octet. */
  function zcrcw(payload: readonly number[]): number[] {
    const marker = 0x6b;
    return [0x18, marker, ...Zmodem.CRC.crc32([...payload, marker])];
  }

  function u32le(value: number): number[] {
    return [value & 0xff, (value >> 8) & 0xff, (value >> 16) & 0xff, (value >>> 24) & 0xff];
  }

  function containsBytes(haystack: readonly number[], needle: readonly number[]): boolean {
    outer: for (let at = 0; at + needle.length <= haystack.length; at += 1) {
      for (let offset = 0; offset < needle.length; offset += 1) {
        if (haystack[at + offset] !== needle[offset]) continue outer;
      }
      return true;
    }
    return false;
  }

  it("ACKs every ZCRCW block and keeps accepting later ZDATA headers", () => {
    const sent: number[] = [];
    const received: number[] = [];
    let detection: Detection | undefined;
    const sentry = createZmodemSentry({
      send: (data) => sent.push(...data),
      toTerminal: () => {},
      onDetect: (value) => { detection = value; },
      onRetract: () => {},
    });

    sentry.consume(new Uint8Array(hexHeader(0x00)).buffer);
    expect(detection?.get_session_role()).toBe("receive");
    const session = detection!.confirm();
    session.on("offer", (offer) => {
      void offer.accept({ on_input: (payload) => received.push(...payload) });
    });
    void session.start?.();

    const filePayload = [...new TextEncoder().encode("a.txt"), 0, ...new TextEncoder().encode("3 0 0 1 1 3")];
    sentry.consume(new Uint8Array([...bin32Header(0x04, [0, 0, 0, 1]), ...filePayload, ...zcrcw(filePayload)]).buffer);

    const firstBlock = [...new TextEncoder().encode("abc")];
    sentry.consume(new Uint8Array([...bin32Header(0x0a, u32le(0)), ...firstBlock, ...zcrcw(firstBlock)]).buffer);
    const zack = [0x2a, 0x2a, 0x18, 0x42, 0x30, 0x33]; // ** ZDLE 'B' "03"
    expect(containsBytes(sent, zack)).toBe(true);

    const secondBlock = [...new TextEncoder().encode("def")];
    expect(() => {
      sentry.consume(new Uint8Array([...bin32Header(0x0a, u32le(3)), ...secondBlock, ...zcrcw(secondBlock)]).buffer);
    }).not.toThrow();
    expect(new TextDecoder().decode(Uint8Array.from(received))).toBe("abcdef");
  });

  // issue #361 复测（11M 日志）：#302 合帧把多包终端输出拼成 >128KiB–4MiB 的段，
  // zmodem.js 原版的 push.apply / unshift.apply 会超过 V8/JSC 参数栈上限，直接抛
  // RangeError: Maximum call stack size exceeded。
  it("consumes >256KiB idle and active-receive bursts without overflowing the call stack (issue #361)", () => {
    const idleSentry = createZmodemSentry({
      send: () => {},
      toTerminal: () => {},
      onDetect: () => {},
      onRetract: () => {},
    });
    const bigIdle = new Uint8Array(256 * 1024);
    bigIdle.fill(0x41);
    expect(() => idleSentry.consume(bigIdle.buffer)).not.toThrow();

    let detection: Detection | undefined;
    let receivedBytes = 0;
    const recvSentry = createZmodemSentry({
      send: () => {},
      toTerminal: () => {},
      onDetect: (value) => { detection = value; },
      onRetract: () => {},
    });
    recvSentry.consume(new Uint8Array(hexHeader(0x00)).buffer);
    const session = detection!.confirm();
    session.on("offer", (offer) => {
      void offer.accept({ on_input: (payload) => { receivedBytes += payload.length; } });
    });
    void session.start?.();

    const totalBytes = 256 * 1024;
    const filePayload = [...new TextEncoder().encode("big.log"), 0, ...new TextEncoder().encode(`${totalBytes} 0 0 1 1 ${totalBytes}`)];
    recvSentry.consume(new Uint8Array([...bin32Header(0x04, [0, 0, 0, 1]), ...filePayload, ...zcrcw(filePayload)]).buffer);

    // 256 KiB 的单次合并 ZDATA burst（256 个 1 KiB ZCRCG/ZCRCE 子包拼在一次 consume 里）。
    const zdle = new Zmodem.ZDLE({ escape_ctrl_chars: false });
    const parts: number[][] = [bin32Header(0x0a, u32le(0))];
    const block = new Array<number>(1024).fill(0x61); // 'a'
    for (let i = 0; i < 256; i += 1) {
      const spkt = Zmodem.Subpacket.build(block, i === 255 ? "end_no_ack" : "no_end_no_ack");
      parts.push(spkt.encode32(zdle));
    }
    parts.push(bin32Header(0x0b, u32le(totalBytes)));
    const totalWire = parts.reduce((sum, part) => sum + part.length, 0);
    const burst = new Uint8Array(totalWire);
    let offset = 0;
    for (const part of parts) {
      burst.set(part, offset);
      offset += part.length;
    }

    expect(() => recvSentry.consume(burst.buffer)).not.toThrow();
    expect(receivedBytes).toBe(totalBytes);
  });

  it("ZDLE-encodes a 64KiB control-byte chunk without overflowing the call stack (issue #361)", () => {
    const zdle = new Zmodem.ZDLE({ escape_ctrl_chars: true });
    const allControl = new Array<number>(64 * 1024).fill(0x18);
    expect(() => zdle.encode(allControl)).not.toThrow();
    expect(allControl.length).toBe(128 * 1024);
  });
});
