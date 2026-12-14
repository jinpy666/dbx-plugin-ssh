import * as Zmodem from "zmodem.js";
import type { Detection, Session, Sentry, Transfer, ZmodemFileDetails, ZmodemOffer } from "zmodem.js";

export interface ZmodemUploadProgress {
  file: File;
  fileIndex: number;
  fileCount: number;
  fileTransferred: number;
  totalTransferred: number;
  totalSize: number;
}

export interface ZmodemSentryHandlers {
  send(data: Uint8Array): void;
  toTerminal(data: Uint8Array): void;
  onDetect(detection: Detection): void;
  onRetract(): void;
}

const ZMODEM_CHUNK_SIZE = 64 * 1024;
/** 单次喂给 zmodem.js 的上限（16 KiB，issue #361）：低于 V8/JSC 的 apply 栈上限，
 *  且把 zmodem.js 内部 `_input_buffer` 控在小窗内，避免 4 MiB 合帧引发 O(N²) splice 退化。 */
export const ZMODEM_CONSUME_CHUNK_BYTES = 16 * 1024;

/** 按 `chunkSize`（默认 16 KiB）切分帧并依次回调；回调返回 `false` 立即中止遍历。 */
export function forEachZmodemConsumeChunk(
  data: Uint8Array,
  visit: (slice: Uint8Array, offset: number) => boolean | void,
  chunkSize = ZMODEM_CONSUME_CHUNK_BYTES,
): void {
  if (data.byteLength <= chunkSize) {
    if (data.byteLength) visit(data, 0);
    return;
  }
  for (let offset = 0; offset < data.byteLength; offset += chunkSize) {
    const slice = data.subarray(offset, Math.min(offset + chunkSize, data.byteLength));
    if (visit(slice, offset) === false) return;
  }
}

/**
 * Decision for an incoming ZMODEM detection. The terminal owns the stream for
 * exactly one transfer at a time:
 * - a "send"-role session (peer announcing `sz`, i.e. offering files) is
 *   confirmed only when it matches the locally pending upload queue;
 * - a "receive"-role session (peer running `sz`, i.e. sending files to us) is
 *   confirmed whenever downloads are allowed and no upload is queued;
 * - everything else is denied so the peer's session terminates cleanly
 *   (deny() sends the ZMODEM abort sequence) instead of hanging the wire.
 */
export type ZmodemDetectionDecision =
  | { action: "confirm"; role: "send" | "receive" }
  | { action: "prompt-upload" }
  | { action: "deny"; reason: "uploadPending" | "roleMismatch" };

export function decideZmodemDetection(
  detection: { get_session_role(): string },
  pendingUploadFiles: boolean,
  receiveAllowed = true,
  options: { promptPeerRz?: boolean } = {},
): ZmodemDetectionDecision {
  const role = detection.get_session_role();
  if (role === "send") {
    if (pendingUploadFiles) return { action: "confirm", role };
    // 经典 lrzsz rz（用户在远端手敲 rz，issue #171）：send 角色检测携带的是
    // 完整 hex ZRINIT——机器生成且经 zmodem.js 帧解析 + CRC16 校验才走到这，
    // 自然文本误中需要刻意构造。提示式接管：不自动弹窗、不自动占线，用户
    // 选择参与才 confirm；超时/取消一律 deny（远端干净退出）。关闭提示时
    // 维持既有语义（deny = 发 abort 序列让对端结束）。
    if (options.promptPeerRz) return { action: "prompt-upload" };
    return { action: "deny", reason: "roleMismatch" };
  }
  if (pendingUploadFiles) return { action: "deny", reason: "uploadPending" };
  if (role === "receive" && receiveAllowed) return { action: "confirm", role };
  return { action: "deny", reason: "roleMismatch" };
}

const ZMODEM_FALLBACK_FILE_NAME = "download";
/** Leaves headroom for conflict-rename suffixes on every filesystem. */
const ZMODEM_MAX_FILE_NAME_CHARS = 180;
const WINDOWS_RESERVED_NAME = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;

/**
 * The offer name is remote-controlled: a `../../` segment must never steer
 * the file outside the download target. Reduce it to a single safe basename
 * (POSIX and Windows separators, control characters, Windows-illegal glyphs
 * and reserved device names included) with a guaranteed non-empty result.
 */
export function sanitizeZmodemFileName(rawName: string): string {
  let name = rawName.split(/[\\/]+/).pop() ?? "";
  name = name.replace(/[\u0000-\u001f\u007f]/g, "");
  name = name.replace(/[<>:"|?*]/g, "_");
  name = name.replace(/[. ]+$/g, "");
  if (WINDOWS_RESERVED_NAME.test(name)) name = `_${name}`;
  if (name.length > ZMODEM_MAX_FILE_NAME_CHARS) name = [...name].slice(0, ZMODEM_MAX_FILE_NAME_CHARS).join("");
  return name || ZMODEM_FALLBACK_FILE_NAME;
}

export function createZmodemSentry(handlers: ZmodemSentryHandlers): Sentry {
  return new Zmodem.Sentry({
    sender(data) {
      handlers.send(Uint8Array.from(data));
    },
    to_terminal(data) {
      if (data.length) handlers.toTerminal(Uint8Array.from(data));
    },
    on_detect: handlers.onDetect,
    on_retract: handlers.onRetract,
  });
}

// ---------------------------------------------------------------------------
// 检测定界器（issue #307）：恢复「hex 首帧 = 独立 burst」的检测前提。
//
// zmodem.js Sentry._parse 只在 hex 首帧恰为本次 consume 末尾时发出检测；
// 否则首帧字节已从其缓存剔除，若尾部杂字节把哨兵挤出 21 字节缓存窗口，
// 该次检测连同哨兵一起永久丢失。逐帧消费时代 PTY 写边界天然满足此前提；
// #302 合帧后同一 drain 批次里的回显/提示符等杂字节会跟在 ZRQINIT 后面，
// 远端 sz 的检测就此静默失效——状态条、进度、完成提示全不出现。
// ---------------------------------------------------------------------------

/** ZMODEM hex 首帧哨兵：`**` + ZDLE(0x18) + 'B'。 */
const ZMODEM_HEX_SENTINEL = [0x2a, 0x2a, 0x18, 0x42];
const ZMODEM_IS_HEX = /^[0-9a-f]$/i;

function bytesEqualAt(buf: Uint8Array, at: number, expected: readonly number[]): boolean {
  if (at + expected.length > buf.length) return false;
  for (let i = 0; i < expected.length; i += 1) {
    if (buf[at + i] !== expected[i]) return false;
  }
  return true;
}

function findHexSentinel(buf: Uint8Array, from: number): number {
  for (let at = from; at + ZMODEM_HEX_SENTINEL.length <= buf.length; at += 1) {
    if (bytesEqualAt(buf, at, ZMODEM_HEX_SENTINEL)) return at;
  }
  return -1;
}

/**
 * buf[at] 是哨兵。判定 hex 首帧的形状：
 * - 返回 >0：完整首帧的结束索引（哨兵 + 14 hex + CR/LF，可选紧随 XON）；
 * - 返回 -1：形状破坏（必不是首帧，可直接按显示字节放行）；
 * - 返回 -2：字节不足（可能是跨帧首帧，需要等待）。
 */
function classifyHexHeader(buf: Uint8Array, at: number): number {
  const hexEnd = at + 18;
  for (let i = at + 4; i < hexEnd; i += 1) {
    if (i >= buf.length) return -2;
    if (!ZMODEM_IS_HEX.test(String.fromCharCode(buf[i]))) return -1;
  }
  if (hexEnd >= buf.length) return -2;
  const cr = buf[hexEnd];
  if (cr !== 0x0d && cr !== 0x8d) return -1;
  const lfIndex = hexEnd + 1;
  if (lfIndex >= buf.length) return -2;
  const lf = buf[lfIndex];
  if (lf !== 0x0a && lf !== 0x8a) return -1;
  const xonIndex = lfIndex + 1;
  // zmlib 的 XON(0x11)：lrzsz hex 首帧可能紧跟一个（被流控吃掉也无妨）。
  if (xonIndex < buf.length && buf[xonIndex] === 0x11) return xonIndex + 1;
  return lfIndex + 1;
}

/** buf 尾部若挂着已含控制字节 0x18 (CAN) 的哨兵前缀（仅 `**\x18`），返回 3；
 *  普通可打印字符 `*` / `**` 绝不扣留（issue #365：交互输入 `ls test*` 后
 *  没有下一帧到达，扣留 `*` 会导致命令行通配符不显示），改由首帧影子在下一帧
 *  做跨帧续判。 */
function tailControlSentinelLength(buf: Uint8Array): number {
  const n = buf.length;
  if (n >= 3 && buf[n - 3] === 0x2a && buf[n - 2] === 0x2a && buf[n - 1] === 0x18) return 3;
  return 0;
}

function concatBytes(head: Uint8Array, tail: Uint8Array): Uint8Array {
  const joined = new Uint8Array(head.length + tail.length);
  joined.set(head, 0);
  joined.set(tail, head.length);
  return joined;
}

/** hex 首帧的最长字节数（哨兵 4 + 14 hex + CR/LF，可紧随 XON），也是影子上限。 */
const ZMODEM_MAX_HEADER_PREFIX = 21;
const NO_BYTES = new Uint8Array(0);

/**
 * `stream` 末尾仍可能是 hex 首帧前缀的最长后缀：`*`、`**`、`**\x18`，或含哨兵
 * 的未完首帧（形状未破、仅字节不足）；没有则返回空。
 */
function headerTail(stream: Uint8Array): Uint8Array {
  for (let len = Math.min(stream.length, ZMODEM_MAX_HEADER_PREFIX); len >= 1; len -= 1) {
    const candidate = stream.subarray(stream.length - len);
    if (len < ZMODEM_HEX_SENTINEL.length) {
      if (candidate.every((byte, i) => byte === ZMODEM_HEX_SENTINEL[i])) return candidate;
    } else if (
      bytesEqualAt(candidate, 0, ZMODEM_HEX_SENTINEL) &&
      classifyHexHeader(candidate, 0) === -2
    ) {
      return candidate;
    }
  }
  return NO_BYTES;
}

/** 含控制字符 `0x18` 的暂扣半帧兜底释放时限（ms）：真 ZMODEM 首帧一次 write
 *  发出、毫秒级续齐；若远端只是打印了 `**\x18` 后静默，到时按普通显示放行。 */
export const ZMODEM_HOLD_FLUSH_MS = 150;

export interface ZmodemDetectionFeeder {
  feed(data: Uint8Array): void;
  /** 立即释放暂扣中的未完半帧（按普通显示字节放行）。 */
  flush(): void;
  /** 清空暂扣缓存、首帧影子与兜底定时器（重连/重建 sentry/卸载时调用）。 */
  reset(): void;
}

export interface ZmodemDetectionFeederOptions {
  /** 暂扣释放时限（ms）；0 表示一直扣到下一帧。 */
  holdTimeoutMs?: number;
  /**
   * 暂扣释放时的显示出口。提供后，释放的字节只上屏、不喂 sentry：它们可能是
   * 未完 hex 首帧的前缀，进了 sentry 缓存会挡住晚到续帧的检测；续帧真正到达时
   * 由定界器连同前缀整帧喂入（恰好一次）。
   */
  onFlush?: (data: Uint8Array) => void;
}

/**
 * 把下行帧按检测边界切分后喂给 sentry 的 consume。显示流只是重新分块，不增
 * 不减：除经 `onFlush` 放行的暂扣字节外，每个字节恰好喂入一次、顺序不变（放行
 * 的字节仅在之后真有续帧补齐首帧时才随整帧喂入）。空闲时（无活动会话）使用。
 * 会话进行中不必喂入：会话内解析是真正的流式解析，与 burst 边界无关。
 *
 * `isHexFrame` 只对「完整 hex 首帧」为 true：zmodem.js 对无会话字节一律
 * 回送 to_terminal，连检测用的 ZRQINIT 和失会话后的 ZFIN（`**B08…`）都
 * 照打上屏（issue #361 截图 1）；调用方据此在 consume 期间抑制该段回显。
 *
 * 零延迟原则（issue #365）：普通可打印 `*`/`**` 立即透传显示，仅记入「影子」
 * （已放行字节流末尾仍可能是首帧前缀的最长后缀）；仅当出现控制字节
 * `0x18 (CAN)` 构成未完协议前缀时才短暂扣留，并挂 `holdTimeoutMs` 兜底释放，
 * 杜绝交互命令行的通配符被吞。放行不等于放弃：放行字节若仍是首帧前缀同样留作
 * 影子，晚到的续帧照样能被检测。
 */
export function createZmodemDetectionFeeder(
  consume: (data: Uint8Array, isHexFrame: boolean) => void,
  options: ZmodemDetectionFeederOptions = {},
): ZmodemDetectionFeeder {
  const holdTimeoutMs = options.holdTimeoutMs ?? ZMODEM_HOLD_FLUSH_MS;
  // 帧尾未完的含 0x18 协议前缀/首帧残留（≤21 字节），与下一帧拼合后再判定。
  let held: Uint8Array = NO_BYTES;
  // 与 held 配套：held 之前已透传/已放行、可与 held 拼成首帧的前缀字节。
  let heldShadow: Uint8Array = NO_BYTES;
  // 已放行字节流的末尾里仍可能是首帧前缀的最长后缀（`*`/`**`/`**\x18`/未完首帧）。
  let shadow: Uint8Array = NO_BYTES;
  let flushTimer: ReturnType<typeof setTimeout> | undefined;

  function clearFlushTimer() {
    if (flushTimer !== undefined) {
      clearTimeout(flushTimer);
      flushTimer = undefined;
    }
  }

  function armHold(slice: Uint8Array, prefixShadow: Uint8Array) {
    held = slice;
    heldShadow = prefixShadow;
    shadow = NO_BYTES;
    clearFlushTimer();
    if (holdTimeoutMs > 0) {
      flushTimer = setTimeout(() => flush(), holdTimeoutMs);
    }
  }

  function emitDisplay(slice: Uint8Array) {
    if (!slice.length) return;
    shadow = headerTail(
      slice.length >= ZMODEM_MAX_HEADER_PREFIX ? slice : concatBytes(shadow, slice),
    );
    consume(slice, false);
  }

  /**
   * 判定「影子 + buf」是否构成跨帧拆分的 `**\x18B...` hex 首帧：
   * - 返回 >0：完整首帧在 `buf` 中的结束偏移（对应段已按 isHexFrame=true 消费）；
   * - 返回 -2：仍未收齐，已将 `buf` 暂扣进 `held`；
   * - 返回 0：不是跨帧首帧（或形状已破），调用方应按普通流从 offset 0 扫描 `buf`。
   */
  function tryConsumeSplitHeader(buf: Uint8Array, prefixShadow: Uint8Array): number {
    // 影子 3 字节以上即已含完整哨兵（`**\x18` 或放行后的更长残帧），buf 是纯续帧；
    // 影子为 `*`/`**` 时：buf 以 `*\x18` 开头则取影子最后一个 `*` 与之成对，
    // 以 `\x18` 开头则需影子恰为 `**`。
    let effective: Uint8Array;
    if (prefixShadow.length >= 3) {
      effective = prefixShadow;
    } else if (buf.length >= 2 && buf[0] === 0x2a && buf[1] === 0x18) {
      effective = prefixShadow.subarray(prefixShadow.length - 1);
    } else if (prefixShadow.length === 2 && buf.length >= 1 && buf[0] === 0x18) {
      effective = prefixShadow;
    } else {
      return 0;
    }
    const virtual = concatBytes(effective, buf);
    if (virtual.length < ZMODEM_HEX_SENTINEL.length) {
      armHold(buf.slice(), effective);
      return -2;
    }
    if (virtual[3] !== 0x42) return 0;
    const end = classifyHexHeader(virtual, 0);
    if (end === -2) {
      armHold(buf.slice(), effective);
      return -2;
    }
    if (end === -1) return 0;
    // 完整跨帧 hex 首帧：连同影子前缀喂成完整 `virtual[0..end]`，独占一个 burst
    // （issue #307），绕开 zmodem.js `cache.splice(21)` 丢弃超 21 字节尾部字符的
    // 上游缺陷。影子若是零延迟透传的 `*`/`**`，sentry 缓存里的那几个旧字节排在
    // 完整哨兵之前，会被其 find_subarray 当杂字节剔除，不会挡住解析；调用方见到
    // `isHexFrame=true` 会抑制本 burst 回显。
    consume(virtual.subarray(0, end), true);
    return end - effective.length;
  }

  function flush(): void {
    clearFlushTimer();
    if (!held.length) return;
    const pending = held;
    const flushedShadow = heldShadow;
    held = NO_BYTES;
    heldShadow = NO_BYTES;
    // 放行不等于放弃：放行字节若仍是首帧前缀，留作影子，晚到的续帧照样可检测。
    shadow = headerTail(concatBytes(flushedShadow, pending));
    if (options.onFlush) {
      options.onFlush(pending);
    } else {
      consume(pending, false);
    }
  }

  function reset(): void {
    clearFlushTimer();
    held = NO_BYTES;
    heldShadow = NO_BYTES;
    shadow = NO_BYTES;
  }

  function feed(data: Uint8Array): void {
    if (!data.length) return;
    clearFlushTimer();
    let buf = data;
    // 本帧起点处已放行字节流末尾的首帧影子：跨帧首帧判定与显示流续算都以它为基。
    let baseShadow = shadow;
    if (held.length) {
      // held ≤ 21 字节：拼合而非展开（合帧批次可达 MiB 级，避免中间大数组）。
      buf = concatBytes(held, data);
      baseShadow = heldShadow;
      held = NO_BYTES;
      heldShadow = NO_BYTES;
    }
    shadow = NO_BYTES;

    let cursor = 0;
    if (baseShadow.length) {
      const splitOutcome = tryConsumeSplitHeader(buf, baseShadow);
      if (splitOutcome === -2) return;
      if (splitOutcome > 0) {
        cursor = splitOutcome;
      } else {
        // 不是跨帧首帧：影子交还给显示流，随后的 emitDisplay 接着它续算
        // （逐字节到达的 `*` 仍能累积成 `**` 影子）。
        shadow = baseShadow;
      }
    }

    while (cursor < buf.length) {
      const at = findHexSentinel(buf, cursor);
      if (at < 0) {
        // 快路径：无完整 4 字节哨兵。仅当帧尾已挂 `**\x18`（含 CAN 控制符）才暂扣；
        // 普通 `*`/`**` 立即透传显示，绝不滞留交互输入（issue #365）。
        const keep = tailControlSentinelLength(buf.subarray(cursor));
        const cut = buf.length - keep;
        if (keep > 0) {
          if (cut > cursor) emitDisplay(buf.subarray(cursor, cut));
          armHold(buf.slice(cut), NO_BYTES);
        } else {
          emitDisplay(buf.subarray(cursor));
        }
        return;
      }
      if (at > cursor) emitDisplay(buf.subarray(cursor, at));
      const end = classifyHexHeader(buf, at);
      if (end === -2) {
        // 哨兵起的首帧未完：留到下一帧拼成完整独立 burst（带兜底释放）。
        armHold(buf.slice(at), NO_BYTES);
        return;
      }
      if (end === -1) {
        // 形状破坏：哨兵不是首帧开头，按显示字节放行并从其后继续扫。
        emitDisplay(buf.subarray(at, at + ZMODEM_HEX_SENTINEL.length));
        cursor = at + ZMODEM_HEX_SENTINEL.length;
        continue;
      }
      // 完整 hex 首帧：独占一个 consume burst，检测确定性恢复（issue #307）。
      shadow = NO_BYTES;
      consume(buf.subarray(at, end), true);
      cursor = end;
    }
  }

  return { feed, flush, reset };
}

export async function sendZmodemFiles(session: Session, files: readonly File[], onProgress?: (progress: ZmodemUploadProgress) => void): Promise<void> {
  const totalSize = files.reduce((sum, file) => sum + file.size, 0);
  let totalTransferred = 0;

  for (let fileIndex = 0; fileIndex < files.length; fileIndex += 1) {
    const file = files[fileIndex];
    const bytesRemaining = files.slice(fileIndex).reduce((sum, remaining) => sum + remaining.size, 0);
    const transfer = await session.send_offer({
      name: file.name,
      size: file.size,
      mtime: new Date(file.lastModified),
      files_remaining: files.length - fileIndex,
      bytes_remaining: bytesRemaining,
    });
    if (!transfer) continue;

    const initialOffset = validTransferOffset(transfer, file.size);
    let fileTransferred = initialOffset;
    totalTransferred += initialOffset;

    if (file.size === initialOffset) {
      await transfer.end(new Uint8Array());
      notifyProgress(onProgress, file, fileIndex, files.length, fileTransferred, totalTransferred, totalSize);
      continue;
    }

    while (fileTransferred < file.size) {
      if (session.aborted()) throw new Error("ZMODEM session aborted");
      const end = Math.min(fileTransferred + ZMODEM_CHUNK_SIZE, file.size);
      const chunk = new Uint8Array(await file.slice(fileTransferred, end).arrayBuffer());
      const isLastChunk = end === file.size;
      if (isLastChunk) await transfer.end(chunk);
      else await transfer.send(chunk);
      fileTransferred = end;
      totalTransferred += chunk.byteLength;
      notifyProgress(onProgress, file, fileIndex, files.length, fileTransferred, totalTransferred, totalSize);
    }
  }

  await session.close();
}

/**
 * 接收会话里 offer 处理器失败后，等对端自己收尾的最长时间。
 *
 * lrzsz `sz` 整段发送期间不读输入：此刻中止会话，它随后的 ZFIN（文件已
 * 传完时）或剩余数据（中途失败时）全部失去接管，被当成普通输出刷进终端
 * （issue #361）。对端正常会在一轮往返内 ZFIN/"OO" 收尾；这个宽限只兜
 * 对端再也不收尾的情况，到点把错误交出去、由调用方中止。
 */
export const HANDLER_ERROR_GRACE_MS = 5000;

/**
 * Receive-side session pump: starts the session (the ZRINIT that invites the
 * sender's first ZFILE is emitted by `start()`, not by `confirm()`) and
 * registers the batch offer handler. Resolves once the session ends
 * (ZFIN/OO, abort, or peer loss) — after any in-flight offer handler settles,
 * so the caller's completion callback sees the final save bookkeeping
 * (issue #336: sz's ZFIN/"OO" tail races the still-running `local/saveFile`
 * IPC; settling early made the 10MB-class success notice silently vanish
 * while the file did land on disk). An offer handler that throws resolves the
 * promise with `{ error }` only once the session ends or the grace period
 * runs out: settling early made the caller abort a healthy session and hand
 * the peer's tail to the terminal (issue #361). A rejection inside the event
 * emitter would otherwise surface as an unhandled rejection while the wire
 * sits idle.
 */
export function receiveZmodemSession(session: Session, onOffer: (offer: ZmodemOffer) => Promise<void> | void): Promise<{ error?: unknown }> {
  return new Promise((resolve) => {
    let settled = false;
    let endSeen = false;
    let pendingHandlers = 0;
    let handlerError: { error: unknown } | undefined;
    let graceTimer: ReturnType<typeof setTimeout> | undefined;
    const settle = (outcome: { error?: unknown }) => {
      if (settled) return;
      settled = true;
      if (graceTimer !== undefined) clearTimeout(graceTimer);
      resolve(outcome);
    };
    session.on("offer", (offer) => {
      pendingHandlers += 1;
      Promise.resolve()
        .then(() => onOffer(offer))
        .catch((cause) => {
          const failure = (handlerError ??= { error: cause });
          // 不在此处结算：会话仍在线，让对端把 ZFIN/"OO" 走完（issue #361）。
          graceTimer ??= setTimeout(() => settle(failure), HANDLER_ERROR_GRACE_MS);
        })
        .finally(() => {
          pendingHandlers -= 1;
          if (endSeen && pendingHandlers === 0) settle(handlerError ?? {});
        });
    });
    session.on("session_end", () => {
      endSeen = true;
      if (pendingHandlers === 0) settle(handlerError ?? {});
    });
    // Receive sessions must be started explicitly: start() emits the ZRINIT
    // that invites the sender's first ZFILE (confirm() alone stays silent).
    void session.start?.()?.catch(() => undefined);
    if (session.has_ended()) {
      endSeen = true;
      if (pendingHandlers === 0) settle(handlerError ?? {});
    }
  });
}

/** Concatenates spooled receive chunks into one standalone buffer. */
export function mergeZmodemChunks(chunks: readonly Uint8Array[]): Uint8Array {
  const total = chunks.reduce((sum, chunk) => sum + chunk.length, 0);
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.length;
  }
  return merged;
}

export type { ZmodemFileDetails, ZmodemOffer };

/** Clamps the peer-declared resume offset into [0, fileSize]; non-finite or
 * out-of-range values restart from zero instead of hanging the chunk loop. */
export function validTransferOffset(transfer: Transfer, fileSize: number): number {
  const offset = transfer.get_offset();
  return Number.isFinite(offset) && offset >= 0 && offset <= fileSize ? offset : 0;
}

function notifyProgress(callback: ((progress: ZmodemUploadProgress) => void) | undefined, file: File, fileIndex: number, fileCount: number, fileTransferred: number, totalTransferred: number, totalSize: number) {
  callback?.({
    file,
    fileIndex,
    fileCount,
    fileTransferred,
    totalTransferred,
    totalSize,
  });
}
