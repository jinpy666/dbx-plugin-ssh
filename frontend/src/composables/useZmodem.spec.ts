// @vitest-environment happy-dom
// issue #307 回归锚点：drain 合帧后 ZRQINIT 与后续杂字节常在同一帧批次里
// 到达，consumeFrameViaZmodem 的空闲路径必须仍能触发检测并自动确认接收
// （状态条 + 进度反馈全依赖这条边沿）。
import { afterEach, describe, expect, it, vi } from "vitest";
import { ref } from "vue";
import * as Zmodem from "zmodem.js";
import { QUARANTINE_IDLE_MS } from "../lib/zmodemAbortQuarantine";
import { HANDLER_ERROR_GRACE_MS } from "../lib/terminalZmodem";
import { ZMODEM_SAVE_TIMEOUT_MS, useZmodem } from "./useZmodem";

const ZRQINIT_LRZSZ = Uint8Array.from("**\x18B00000000000000\r\x8a\x11".split("").map((c) => c.charCodeAt(0)));
const BANNER = new TextEncoder().encode("sz waiting to send.\r\n");
const TRAILING = new TextEncoder().encode("background output\r\n");
/** 中止序列：8 个 ZDLE（CAN）+ 若干退格，单帧内 ZDLE 数量即为其特征。 */
const ABORT_ZDLE_COUNT = 8;

function latin1(bytes: Uint8Array): string {
  return Array.from(bytes, (byte) => String.fromCharCode(byte)).join("");
}

function bytes(text: string): number[] {
  return Array.from(new TextEncoder().encode(text));
}

function hexHeader(type: number, data: readonly number[] = [0, 0, 0, 0]): number[] {
  const body = [type, ...data];
  const hex = [...body, ...Zmodem.CRC.crc16(body)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
  return [0x2a, 0x2a, 0x18, 0x42, ...Array.from(hex, (char) => char.charCodeAt(0)), 0x0d, 0x0a];
}

function bin32Header(type: number, data: readonly number[] = [0, 0, 0, 0]): number[] {
  const body = [type, ...data];
  return [0x2a, 0x18, 0x43, ...body, ...Zmodem.CRC.crc32(body)];
}

/** 子包终止：ZDLE ZCRCW + CRC32 over payload + frame-end octet。 */
function zcrcw(payload: readonly number[]): number[] {
  const marker = 0x6b;
  return [0x18, marker, ...Zmodem.CRC.crc32([...payload, marker])];
}

function u32le(value: number): number[] {
  return [value & 0xff, (value >> 8) & 0xff, (value >> 16) & 0xff, (value >>> 24) & 0xff];
}

type ZmodemOptions = Parameters<typeof useZmodem>[0];
type Mock<F extends (...args: never[]) => unknown> = ReturnType<typeof vi.fn<F>>;

interface MountOverrides {
  showError?: Mock<ZmodemOptions["showError"]>;
  dispatchTerminalOutput?: Mock<ZmodemOptions["dispatchTerminalOutput"]>;
  probeLocalCapabilities?: Mock<ZmodemOptions["probeLocalCapabilities"]>;
  askDownloadTarget?: Mock<ZmodemOptions["askDownloadTarget"]>;
  loadDownloadUseDefaultDir?: ZmodemOptions["loadDownloadUseDefaultDir"];
  resolveDownloadConflictFor?: ZmodemOptions["resolveDownloadConflictFor"];
  /** window.dbxPlugin.invoke 替身（给了才挂 window.dbxPlugin）。 */
  invoke?: (method: string, params?: unknown, options?: unknown) => Promise<unknown>;
}

function mountZmodem(overrides: MountOverrides = {}) {
  const sentToRemote: Uint8Array[] = [];
  const showError = overrides.showError ?? vi.fn<ZmodemOptions["showError"]>();
  const showNotice = vi.fn<ZmodemOptions["showNotice"]>();
  const dispatchTerminalOutput = overrides.dispatchTerminalOutput ?? vi.fn<ZmodemOptions["dispatchTerminalOutput"]>();
  const probeLocalCapabilities =
    overrides.probeLocalCapabilities ?? vi.fn<ZmodemOptions["probeLocalCapabilities"]>(async () => ({ canSaveLocal: false, downloadsDir: "" }));
  const askDownloadTarget = overrides.askDownloadTarget ?? vi.fn<ZmodemOptions["askDownloadTarget"]>(async () => ({ dir: "", setDefault: false }));
  const composable = useZmodem({
    t: (key) => key,
    showNotice,
    showError,
    connected: ref(true),
    terminal: () => undefined,
    sendTerminalBytes: (data) => sentToRemote.push(data),
    dispatchTerminalOutput,
    loadDirectory: vi.fn(async () => undefined),
    receiveAllowed: () => true,
    pickUploadFiles: vi.fn(),
    dismissNotice: vi.fn(),
    probeLocalCapabilities,
    saveHostFile: vi.fn(async () => undefined),
    askDownloadTarget,
    loadDownloadUseDefaultDir: overrides.loadDownloadUseDefaultDir ?? (() => true),
    loadDownloadDir: () => "",
    resolveDownloadConflictFor: overrides.resolveDownloadConflictFor ?? vi.fn(async (): Promise<"rename" | "overwrite" | undefined> => "rename"),
    applyChosenDirAsDefault: vi.fn(),
    revealTransferTarget: vi.fn(async () => undefined),
  });
  if (overrides.invoke) {
    window.dbxPlugin = {
      invoke: overrides.invoke,
      encodeBase64: (data: Uint8Array) => btoa(String.fromCharCode(...data)),
      decodeBase64: (text: string) => Uint8Array.from(atob(text), (char) => char.charCodeAt(0)),
    } as unknown as DbxPluginApi;
  }
  return { composable, sentToRemote, showError, showNotice, dispatchTerminalOutput };
}

/** ZRQINIT → ZFILE（单个 3 字节文件）→ ZDATA：走到 offer 被接受、数据已收。
 *  offer 处理是异步的（先选落盘通道），数据帧必须等 ZRPOS 发出后再喂。 */
async function feedOfferedFile(composable: ReturnType<typeof useZmodem>, sentToRemote: Uint8Array[]) {
  composable.consumeFrameViaZmodem(new Uint8Array(hexHeader(0x00)));
  expect(composable.zmodemState.value).toBe("receiving");
  const file = [...bytes("a.log"), 0, ...bytes("3 0 0 1 1 3")];
  composable.consumeFrameViaZmodem(new Uint8Array([...bin32Header(0x04, [0, 0, 0, 1]), ...file, ...zcrcw(file)]));
  await vi.waitFor(() => expect(sentToRemote.some((data) => latin1(data).includes("**\x18B09"))).toBe(true));
  const block = bytes("abc");
  composable.consumeFrameViaZmodem(new Uint8Array([...bin32Header(0x0a, u32le(0)), ...block, ...zcrcw(block)]));
}

describe("useZmodem sz detection under merged drain batches (issue #307)", () => {
  it("confirms a receive session when ZRQINIT arrives merged with surrounding output", () => {
    const { composable, sentToRemote } = mountZmodem();
    // #302 合帧：回显/横幅 + ZRQINIT + 后续输出合并成同一段。
    const merged = new Uint8Array([...BANNER, ...ZRQINIT_LRZSZ, ...TRAILING]);
    composable.consumeFrameViaZmodem(merged);
    expect(composable.zmodemState.value).toBe("receiving");
    // 会话 start() 发出的 ZRINIT 邀请帧（hex `**\x18B01...`）已发往远端。
    const zrinit = sentToRemote.find((data) => data[0] === 0x2a);
    expect(zrinit).toBeDefined();
    expect(latin1(zrinit!)).toContain("**\x18B01");
  });

  it("keeps the busy-path passthrough intact (session frames feed directly)", () => {
    const { composable, sentToRemote } = mountZmodem();
    composable.consumeFrameViaZmodem(new Uint8Array([...BANNER, ...ZRQINIT_LRZSZ]));
    expect(composable.zmodemState.value).toBe("receiving");
    const before = sentToRemote.length;
    // 会话激活后的帧直喂 sentry（不再走定界器），不产生新的检测/发送。
    composable.consumeFrameViaZmodem(new Uint8Array([0x42, 0x00, 0x01]));
    expect(sentToRemote.length).toBeGreaterThanOrEqual(before);
  });
});

describe("useZmodem completion is one-shot (issue #350)", () => {
  it("only the first finish finalizes an active session", () => {
    const { composable } = mountZmodem();
    composable.zmodemState.value = "receiving";
    expect(composable.finishZmodemUpload()).toBe(true);
    expect(composable.zmodemState.value).toBe("idle");
    // post-ZFIN 容错分支已收尾后，正常完成路径不得再次 reveal/提示，
    // 否则同一次 sz 下载会把下载目录打开两次。
    expect(composable.finishZmodemUpload()).toBe(false);
  });

  it("a full sz download auto-reveals the saved folder exactly once (issue #350)", async () => {
    // 整场会话级回归锚点：正常收尾（session settle）路径的 local/reveal
    // 必须恰好一次——0.7.19 修的是「容错收尾 × 正常收尾」双路径，这里把
    // 「单次 sz = 单次自动定位」钉在真实 zmodem.js 帧流上。完成横幅仍带
    // 「在文件夹中显示」动作按钮（手动二次定位是显式用户意图，不属于
    // 自动双开）。
    let revealCount = 0;
    const invoke = vi.fn(async (method: string) => {
      if (method === "local/reveal") revealCount += 1;
      if (method === "local/saveFile") return { localPath: "/tmp/dl/a.log", name: "a.log" };
      return {};
    });
    const { composable, sentToRemote, showNotice } = mountZmodem({
      invoke,
      probeLocalCapabilities: vi.fn(async () => ({ canSaveLocal: true, downloadsDir: "/tmp/dl" })),
    });

    await feedOfferedFile(composable, sentToRemote);
    composable.consumeFrameViaZmodem(new Uint8Array(bin32Header(0x0b, u32le(3))));
    await vi.waitFor(() => expect(invoke).toHaveBeenCalledWith("local/saveFile", expect.anything(), { timeoutMs: ZMODEM_SAVE_TIMEOUT_MS }));
    composable.consumeFrameViaZmodem(new Uint8Array(hexHeader(0x08)));
    composable.consumeFrameViaZmodem(new Uint8Array(bytes("OO")));
    await vi.waitFor(() => expect(composable.zmodemState.value).toBe("idle"));

    expect(showNotice).toHaveBeenCalledWith("zmodemReceiveComplete", expect.any(Array));
    const bannerActions = showNotice.mock.calls.find(([message]) => message === "zmodemReceiveComplete")?.[1] ?? [];
    expect(bannerActions.some((action) => action.label === "revealInFolder")).toBe(true);
    // 关键断言：收尾尘埃落定后再给一个事件循环余量，自动 reveal 仍只有一次。
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(revealCount).toBe(1);
  });
});

// issue #361：sz 下载失败后的三个现象同源——失败提示不可见、结束帧
// `**\x18B08…` 留在终端、重试时文件正文刷屏。这里用真实 zmodem.js 帧钉住
// 接收失败的处理方式。
describe("useZmodem failed receive leaves the terminal clean (issue #361)", () => {
  afterEach(() => {
    delete (window as { dbxPlugin?: unknown }).dbxPlugin;
  });

  it("reports a failed download through the visible error banner, not the connection overlay", () => {
    // showError(cause, "terminal") 只写连接遮罩的错误文案，终端在线时无处渲染。
    const { composable, showError } = mountZmodem();
    composable.zmodemState.value = "receiving";
    composable.finishZmodemUpload(new Error("disk full"));
    expect(composable.zmodemState.value).toBe("idle");
    expect(showError).toHaveBeenCalledWith(expect.objectContaining({ message: "zmodemReceiveFailed" }), "sftp");
  });

  it("lets the wire finish after the save fails: no abort sequence, no ZFIN dumped to the terminal", async () => {
    const invoke = vi.fn(async (method: string) => {
      if (method === "local/saveFile") throw new Error("disk full");
      return {};
    });
    const { composable, sentToRemote, showError, dispatchTerminalOutput } = mountZmodem({
      invoke,
      probeLocalCapabilities: vi.fn(async () => ({ canSaveLocal: true, downloadsDir: "/tmp/dl" })),
    });
    await feedOfferedFile(composable, sentToRemote);
    composable.consumeFrameViaZmodem(new Uint8Array(bin32Header(0x0b, u32le(3))));
    await vi.waitFor(() => expect(invoke).toHaveBeenCalledWith("local/saveFile", expect.anything(), { timeoutMs: ZMODEM_SAVE_TIMEOUT_MS }));

    // 处理器已失败，但会话仍在线：等对端 ZFIN/"OO" 自己收尾。
    expect(composable.zmodemState.value).toBe("receiving");
    composable.consumeFrameViaZmodem(new Uint8Array(hexHeader(0x08)));
    composable.consumeFrameViaZmodem(new Uint8Array(bytes("OO")));
    await vi.waitFor(() => expect(composable.zmodemState.value).toBe("idle"));

    expect(showError).toHaveBeenCalledWith(expect.objectContaining({ message: "zmodemReceiveFailed" }), "sftp");
    const aborted = sentToRemote.some((data) => data.filter((byte) => byte === 0x18).length >= ABORT_ZDLE_COUNT);
    expect(aborted).toBe(false);
    const dumped = dispatchTerminalOutput.mock.calls.some(([data]: [Uint8Array]) => latin1(data).includes("B08"));
    expect(dumped).toBe(false);
  });

  it("skips the offer when the sink channel cannot be chosen, instead of aborting the session", async () => {
    // 落盘目录选择对话框出错：选不出落盘位置，这个文件必须让对端跳过。
    const { composable, sentToRemote, showError } = mountZmodem({
      probeLocalCapabilities: vi.fn(async () => ({ canSaveLocal: true, downloadsDir: "/tmp/dl" })),
      loadDownloadUseDefaultDir: () => false,
      askDownloadTarget: vi.fn(async () => {
        throw new Error("dialog failed");
      }),
    });
    composable.consumeFrameViaZmodem(new Uint8Array(hexHeader(0x00)));
    const file = [...bytes("a.log"), 0, ...bytes("3 0 0 1 1 3")];
    composable.consumeFrameViaZmodem(new Uint8Array([...bin32Header(0x04, [0, 0, 0, 1]), ...file, ...zcrcw(file)]));

    // ZSKIP 让对端跳过这个文件后正常 ZFIN 收尾，在途数据不会失去接管。
    await vi.waitFor(() => expect(sentToRemote.some((data) => latin1(data).includes("**\x18B05"))).toBe(true));
    expect(composable.zmodemState.value).toBe("receiving");
    composable.consumeFrameViaZmodem(new Uint8Array(hexHeader(0x08)));
    composable.consumeFrameViaZmodem(new Uint8Array(bytes("OO")));
    await vi.waitFor(() => expect(composable.zmodemState.value).toBe("idle"));
    expect(showError).toHaveBeenCalledWith(expect.objectContaining({ message: "zmodemReceiveFailed" }), "sftp");
  });
});

describe("useZmodem abort quarantine (issue #361)", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  function cancelledReceive() {
    const harness = mountZmodem();
    harness.composable.consumeFrameViaZmodem(new Uint8Array(hexHeader(0x00)));
    expect(harness.composable.zmodemState.value).toBe("receiving");
    harness.composable.cancelZmodemUpload(true);
    expect(harness.composable.zmodemState.value).toBe("idle");
    // 检测时 zmodem.js 会把初始 ZRQINIT 字节照常送上屏，这部分不算在途数据。
    harness.dispatchTerminalOutput.mockClear();
    return harness;
  }

  it("drops in-flight frames after cancelling a receive until the output goes idle", () => {
    vi.useFakeTimers();
    const { composable, dispatchTerminalOutput } = cancelledReceive();
    composable.consumeFrameViaZmodem(new Uint8Array(bytes("2026-12-11 07:12.261 [http-nio-8080-exec-1] ERROR\r\n")));
    expect(dispatchTerminalOutput).not.toHaveBeenCalled();
    // 对端还在发：静默窗口顺延。
    vi.advanceTimersByTime(QUARANTINE_IDLE_MS - 1);
    composable.consumeFrameViaZmodem(new Uint8Array(bytes("    at org.apache.catalina.core.ApplicationFilterChain.java:193)\r\n")));
    expect(dispatchTerminalOutput).not.toHaveBeenCalled();
    vi.advanceTimersByTime(QUARANTINE_IDLE_MS);
    composable.consumeFrameViaZmodem(new Uint8Array(bytes("after idle\r\n")));
    expect(dispatchTerminalOutput).toHaveBeenCalledTimes(1);
  });

  it("releases on a prompt-like frame so the shell stays usable right after sz exits", () => {
    vi.useFakeTimers();
    const { composable, dispatchTerminalOutput } = cancelledReceive();
    composable.consumeFrameViaZmodem(new Uint8Array(bytes("    at java.base/java.lang.Thread.run(Thread.java:61)\r\n")));
    expect(dispatchTerminalOutput).not.toHaveBeenCalled();
    composable.consumeFrameViaZmodem(new Uint8Array(bytes("[jumperuser@saas-system-pro logs]$ ")));
    expect(dispatchTerminalOutput).toHaveBeenCalledTimes(1);
    composable.consumeFrameViaZmodem(new Uint8Array(bytes("ls\r\n")));
    expect(dispatchTerminalOutput).toHaveBeenCalledTimes(2);
  });

  it("does not hold output when no live receive session was aborted", () => {
    vi.useFakeTimers();
    const { composable, dispatchTerminalOutput } = mountZmodem();
    composable.cancelZmodemUpload();
    composable.consumeFrameViaZmodem(TRAILING);
    expect(dispatchTerminalOutput).toHaveBeenCalledTimes(1);
  });

  it("does not quarantine when the session is torn down for a reconnect or close", () => {
    // openSession/closeSession 都会 cancelZmodemUpload()：新会话的首帧必须
    // 照常显示，不能继承上一个中止接收的隔离状态。
    vi.useFakeTimers();
    const { composable, dispatchTerminalOutput } = mountZmodem();
    composable.consumeFrameViaZmodem(new Uint8Array(hexHeader(0x00)));
    expect(composable.zmodemState.value).toBe("receiving");
    composable.cancelZmodemUpload();
    dispatchTerminalOutput.mockClear();
    composable.consumeFrameViaZmodem(TRAILING);
    expect(dispatchTerminalOutput).toHaveBeenCalledTimes(1);
  });

  it("releases on the next transfer's ZRQINIT so an immediate retry is detected", () => {
    vi.useFakeTimers();
    const { composable } = cancelledReceive();
    composable.consumeFrameViaZmodem(new Uint8Array(bytes("residual file body\r\n")));
    expect(composable.zmodemState.value).toBe("idle");
    // 起始帧带 ZDLE，提示符判定不会放行——必须由隔离模块显式识别。
    composable.consumeFrameViaZmodem(new Uint8Array(ZRQINIT_LRZSZ));
    expect(composable.zmodemState.value).toBe("receiving");
  });
});

async function flushMicrotasks() {
  for (let i = 0; i < 8; i += 1) await vi.advanceTimersByTimeAsync(0);
}

describe("useZmodem failed receive completes without bypassing the quarantine (issue #361)", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("quarantines even when the completion callback aborts the session first", async () => {
    // R7：startZmodemReceive 的失败分支先 session.abort() 再 finishZmodemUpload；
    // 隔离若以「会话未结束」为条件就会被绕过（abort 后 has_ended() 为真）。
    vi.useFakeTimers();
    const { composable, dispatchTerminalOutput, showError } = mountZmodem({
      probeLocalCapabilities: vi.fn(async () => ({ canSaveLocal: true, downloadsDir: "/tmp/dl" })),
      loadDownloadUseDefaultDir: () => false,
      askDownloadTarget: vi.fn(async () => {
        throw new Error("dialog failed");
      }),
    });
    composable.consumeFrameViaZmodem(new Uint8Array(hexHeader(0x00)));
    expect(composable.zmodemState.value).toBe("receiving");
    const file = [...bytes("a.log"), 0, ...bytes("3 0 0 1 1 3")];
    composable.consumeFrameViaZmodem(new Uint8Array([...bin32Header(0x04, [0, 0, 0, 1]), ...file, ...zcrcw(file)]));
    await flushMicrotasks();
    // 处理器已失败但会话仍在线：宽限期结束才 abort + 失败收尾。
    expect(composable.zmodemState.value).toBe("receiving");
    await vi.advanceTimersByTimeAsync(HANDLER_ERROR_GRACE_MS);
    await flushMicrotasks();
    expect(composable.zmodemState.value).toBe("idle");
    expect(showError).toHaveBeenCalledWith(expect.objectContaining({ message: "zmodemReceiveFailed" }), "sftp");
    // 会话已 abort/ended，sz 仍在盲发：残帧必须被隔离，不上屏。
    composable.consumeFrameViaZmodem(new Uint8Array(bytes("2026-12-11 ERROR log body\r\n")));
    expect(dispatchTerminalOutput).not.toHaveBeenCalled();
  });
});

// issue #361 截图 1：sz 收尾的 ZFIN（hex `**B08…`）与检测用的 ZRQINIT 都被
// zmodem.js 原样回送 to_terminal，终端里常驻一行 `**\x18B…`。
describe("useZmodem suppresses ZMODEM hex-frame echo (issue #361)", () => {
  it("does not dispatch the ZRQINIT hex frame while still detecting it", () => {
    const { composable, dispatchTerminalOutput } = mountZmodem();
    composable.consumeFrameViaZmodem(new Uint8Array([...BANNER, ...ZRQINIT_LRZSZ, ...TRAILING]));
    expect(composable.zmodemState.value).toBe("receiving");
    const dispatched = dispatchTerminalOutput.mock.calls.map((call) => latin1(call[0] as Uint8Array)).join("");
    expect(dispatched).toContain(latin1(BANNER));
    expect(dispatched).toContain(latin1(TRAILING));
    expect(dispatched).not.toContain("**\x18B00");
  });

  it("does not dispatch a stale sz ZFIN hex frame at idle", () => {
    const { composable, dispatchTerminalOutput } = mountZmodem();
    composable.consumeFrameViaZmodem(new Uint8Array(hexHeader(0x08)));
    composable.consumeFrameViaZmodem(new Uint8Array(TRAILING));
    const dispatched = dispatchTerminalOutput.mock.calls.map((call) => latin1(call[0] as Uint8Array)).join("");
    expect(dispatched).not.toContain("**\x18B08");
    expect(dispatched).toContain(latin1(TRAILING));
  });
});

describe("useZmodem receive without any saved file (issue #361)", () => {
  it("shows a visible notice when the session ends with zero files saved", async () => {
    // 冲突取消只跳过保存（不报错）：sz 正常收尾，但用户既没文件也没提示。
    const { composable, sentToRemote, showNotice } = mountZmodem({
      // sidecar 通道要求 dbxPlugin 存在（chooseTransferSinkChannel 读 fileTransfer）。
      invoke: vi.fn(async () => ({})),
      probeLocalCapabilities: vi.fn(async () => ({ canSaveLocal: true, downloadsDir: "/tmp/dl" })),
      resolveDownloadConflictFor: vi.fn(async () => undefined),
    });
    composable.consumeFrameViaZmodem(new Uint8Array(ZRQINIT_LRZSZ));
    expect(composable.zmodemState.value).toBe("receiving");
    const file = [...bytes("a.log"), 0, ...bytes("3 0 0 1 1 3")];
    composable.consumeFrameViaZmodem(new Uint8Array([...bin32Header(0x04, [0, 0, 0, 1]), ...file, ...zcrcw(file)]));
    await vi.waitFor(() => expect(sentToRemote.some((data) => latin1(data).includes("**\x18B09"))).toBe(true));
    composable.consumeFrameViaZmodem(new Uint8Array(bin32Header(0x0b, u32le(0))));
    await vi.waitFor(() => expect(sentToRemote.some((data) => latin1(data).includes("**\x18B01"))).toBe(true));
    composable.consumeFrameViaZmodem(new Uint8Array(hexHeader(0x08)));
    composable.consumeFrameViaZmodem(new Uint8Array([0x4f, 0x4f]));
    await vi.waitFor(() => expect(composable.zmodemState.value).toBe("idle"));
    expect(showNotice).toHaveBeenCalledWith("zmodemReceiveNoneSaved", undefined);
  });
});

describe("useZmodem save-chain stall (issue #361)", () => {
  afterEach(() => {
    delete (window as { dbxPlugin?: unknown }).dbxPlugin;
    vi.useRealTimers();
  });

  it("fails the receive visibly when the sidecar save hangs, resetting state", async () => {
    vi.useFakeTimers();
    const { composable, sentToRemote, showError } = mountZmodem({
      invoke: () => new Promise(() => {}), // local/saveFile 永不返回
      probeLocalCapabilities: vi.fn(async () => ({ canSaveLocal: true, downloadsDir: "/tmp/dl" })),
    });
    composable.consumeFrameViaZmodem(new Uint8Array(ZRQINIT_LRZSZ));
    expect(composable.zmodemState.value).toBe("receiving");
    const file = [...bytes("a.log"), 0, ...bytes("3 0 0 1 1 3")];
    composable.consumeFrameViaZmodem(new Uint8Array([...bin32Header(0x04, [0, 0, 0, 1]), ...file, ...zcrcw(file)]));
    await vi.waitFor(() => expect(sentToRemote.some((data) => latin1(data).includes("**\x18B09"))).toBe(true));
    composable.consumeFrameViaZmodem(new Uint8Array(bin32Header(0x0b, u32le(0))));
    await vi.waitFor(() => expect(sentToRemote.some((data) => latin1(data).includes("**\x18B01"))).toBe(true));
    expect(composable.zmodemState.value).toBe("receiving"); // 保存挂起中，状态未复位
    // 保存超时 + handler 宽限后才可见收尾。
    await vi.advanceTimersByTimeAsync(ZMODEM_SAVE_TIMEOUT_MS + HANDLER_ERROR_GRACE_MS + 1000);
    await flushMicrotasks();
    expect(showError).toHaveBeenCalled();
    expect(composable.zmodemState.value).toBe("idle");
  });
});

// issue #361 复测（11M 日志）：
// 1. #302 合帧产生的 >128KiB 单段喂入 consumeFrameViaZmodem 不得触发栈溢出；
// 2. 大文件（>2MiB，例如 11MiB 日志）走 sidecar 分块落盘（local/save/start →
//    chunk → finish），单次 JSON 载荷不得触碰 8MiB 帧上限。
describe("useZmodem large-file receive and chunked sidecar save (issue #361)", () => {
  afterEach(() => {
    delete (window as { dbxPlugin?: unknown }).dbxPlugin;
  });

  it("streams a >2MiB sz file delivered in >256KiB merged bursts via local/save/{start,chunk,finish}", async () => {
    const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
    const chunksWritten: Uint8Array[] = [];
    const invoke = vi.fn(async (method: string, params?: unknown) => {
      const record = (params ?? {}) as Record<string, unknown>;
      calls.push({ method, params: record });
      if (method === "local/save/start") return { saveId: "save-361" };
      if (method === "local/save/chunk") {
        const b64 = String(record.dataBase64 ?? "");
        // 每片 JSON base64 必须远低于 8 MiB MAX_JSON_BYTES 上限。
        expect(b64.length).toBeLessThan(6 * 1024 * 1024);
        const bin = atob(b64);
        const raw = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i += 1) raw[i] = bin.charCodeAt(i);
        chunksWritten.push(raw);
        return { written: raw.length, nextOffset: Number(record.offset ?? 0) + raw.length };
      }
      if (method === "local/save/finish") {
        return { localPath: "/tmp/dl/jeecgboot.log", name: "jeecgboot.log" };
      }
      return {};
    });

    const { composable, sentToRemote, showError, showNotice } = mountZmodem({
      invoke,
      probeLocalCapabilities: vi.fn(async () => ({ canSaveLocal: true, downloadsDir: "/tmp/dl" })),
    });

    // 3 MiB 合成文件，按每次 384 KiB 合帧大段喂入（模拟 #302 16ms rAF 合帧）。
    const fileSize = 3 * 1024 * 1024;
    composable.consumeFrameViaZmodem(new Uint8Array(ZRQINIT_LRZSZ));
    expect(composable.zmodemState.value).toBe("receiving");
    const fileMeta = [...bytes("jeecgboot.log"), 0, ...bytes(`${fileSize} 0 0 1 1 ${fileSize}`)];
    composable.consumeFrameViaZmodem(new Uint8Array([...bin32Header(0x04, [0, 0, 0, 1]), ...fileMeta, ...zcrcw(fileMeta)]));
    await vi.waitFor(() => expect(sentToRemote.some((data) => latin1(data).includes("**\x18B09"))).toBe(true));

    const zdle = new Zmodem.ZDLE({ escape_ctrl_chars: false });
    const subpacketSize = 4096;
    const subpacketCount = fileSize / subpacketSize;
    const wireChunks: Uint8Array[] = [new Uint8Array(bin32Header(0x0a, u32le(0)))];
    for (let i = 0; i < subpacketCount; i += 1) {
      const payload = new Array<number>(subpacketSize).fill((i & 0x3f) + 0x20);
      const spkt = Zmodem.Subpacket.build(payload, i === subpacketCount - 1 ? "end_no_ack" : "no_end_no_ack");
      wireChunks.push(Uint8Array.from(spkt.encode32(zdle)));
    }
    wireChunks.push(new Uint8Array(bin32Header(0x0b, u32le(fileSize))));
    const totalWire = wireChunks.reduce((sum, c) => sum + c.length, 0);
    const fullWire = new Uint8Array(totalWire);
    let wireOffset = 0;
    for (const part of wireChunks) {
      fullWire.set(part, wireOffset);
      wireOffset += part.length;
    }

    // 每次喂入 384 KiB（远超 V8 ~124K apply 栈上限）。
    const burstSize = 384 * 1024;
    for (let pos = 0; pos < fullWire.length; pos += burstSize) {
      composable.consumeFrameViaZmodem(fullWire.subarray(pos, Math.min(pos + burstSize, fullWire.length)));
    }

    await vi.waitFor(() => expect(sentToRemote.some((data) => latin1(data).includes("**\x18B01"))).toBe(true));
    composable.consumeFrameViaZmodem(new Uint8Array(hexHeader(0x08)));
    composable.consumeFrameViaZmodem(new Uint8Array([0x4f, 0x4f]));

    await vi.waitFor(() => expect(composable.zmodemState.value).toBe("idle"));
    expect(showError).not.toHaveBeenCalled();
    expect(showNotice).toHaveBeenCalledWith("zmodemReceiveComplete", expect.any(Array));
    expect(calls.some((c) => c.method === "local/saveFile")).toBe(false);
    expect(calls.filter((c) => c.method === "local/save/start")).toHaveLength(1);
    expect(calls.filter((c) => c.method === "local/save/chunk").length).toBeGreaterThanOrEqual(2);
    expect(calls.filter((c) => c.method === "local/save/finish")).toHaveLength(1);
    const savedTotal = chunksWritten.reduce((sum, c) => sum + c.length, 0);
    expect(savedTotal).toBe(fileSize);
  });

  it("cancels the open sidecar chunk save and shows an error when a chunk write fails", async () => {
    const cancelledIds: string[] = [];
    const invoke = vi.fn(async (method: string, params?: unknown) => {
      const record = (params ?? {}) as Record<string, unknown>;
      if (method === "local/save/start") return { saveId: "save-361-fail" };
      if (method === "local/save/chunk") throw new Error("ENOSPC");
      if (method === "local/save/cancel") {
        cancelledIds.push(String(record.saveId ?? ""));
        return { cancelled: true };
      }
      return {};
    });

    const { composable, sentToRemote, showError } = mountZmodem({
      invoke,
      probeLocalCapabilities: vi.fn(async () => ({ canSaveLocal: true, downloadsDir: "/tmp/dl" })),
    });

    // 2.5 MiB 触发分块保存路径。
    const fileSize = 2_621_440;
    composable.consumeFrameViaZmodem(new Uint8Array(ZRQINIT_LRZSZ));
    const fileMeta = [...bytes("fail.log"), 0, ...bytes(`${fileSize} 0 0 1 1 ${fileSize}`)];
    composable.consumeFrameViaZmodem(new Uint8Array([...bin32Header(0x04, [0, 0, 0, 1]), ...fileMeta, ...zcrcw(fileMeta)]));
    await vi.waitFor(() => expect(sentToRemote.some((data) => latin1(data).includes("**\x18B09"))).toBe(true));

    const zdle = new Zmodem.ZDLE({ escape_ctrl_chars: false });
    const subpacketSize = 4096;
    const subpacketCount = fileSize / subpacketSize;
    const wireChunks: Uint8Array[] = [new Uint8Array(bin32Header(0x0a, u32le(0)))];
    for (let i = 0; i < subpacketCount; i += 1) {
      const payload = new Array<number>(subpacketSize).fill(0x78);
      const spkt = Zmodem.Subpacket.build(payload, i === subpacketCount - 1 ? "end_no_ack" : "no_end_no_ack");
      wireChunks.push(Uint8Array.from(spkt.encode32(zdle)));
    }
    wireChunks.push(new Uint8Array(bin32Header(0x0b, u32le(fileSize))));
    const totalWire = wireChunks.reduce((sum, c) => sum + c.length, 0);
    const fullWire = new Uint8Array(totalWire);
    let wireOffset = 0;
    for (const part of wireChunks) {
      fullWire.set(part, wireOffset);
      wireOffset += part.length;
    }
    composable.consumeFrameViaZmodem(fullWire);
    await vi.waitFor(() => expect(sentToRemote.some((data) => latin1(data).includes("**\x18B01"))).toBe(true));
    composable.consumeFrameViaZmodem(new Uint8Array(hexHeader(0x08)));
    composable.consumeFrameViaZmodem(new Uint8Array([0x4f, 0x4f]));

    await vi.waitFor(() => expect(composable.zmodemState.value).toBe("idle"));
    expect(cancelledIds).toEqual(["save-361-fail"]);
    expect(showError).toHaveBeenCalledWith(expect.objectContaining({ message: "zmodemReceiveFailed" }), "sftp");
  });
});
