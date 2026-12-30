/**
 * 分屏副终端的帧路由：从 useSplitPanes 抽出（体积守卫 + 独立单测）。
 *
 * 与主终端（App.vue 的 pendingTerminalFrames + scheduleTerminalDrain）对齐：
 * - sessionId → 窗格 用 Map 索引 O(1) 查表，不再每帧展开 internals 线性扫描；
 * - 进帧只入 pending，落屏按 requestAnimationFrame 合批，一帧内到达的相邻
 *   输出帧经 mergeTerminalFrames 合并成一次 terminal.write；
 * - 帧头序号用两个 u32 拼出，避免 getBigUint64 的 BigInt 分配。
 *
 * 控制帧（stream === 2）不参与合并，仍按原顺序触发 markPaneClosed。
 * 终端未挂载（xterm 实例尚未创建）时帧只攒在 pending，mountPane 挂好后同步补写。
 */
import type { SplitPaneFrame, SplitPaneInternal, SplitPaneRuntime } from "./useSplitPanes";
import { mergeTerminalFrames } from "../lib/terminalFrameBatch";

const CONTROL_STREAM = 2;
/**
 * pending 条数 / 字节双上限：burst 超限时丢最旧并推进 lastSequence，后续输出仍能落屏。
 * 条数上限必须明显大于后端 `ssh/terminal/replay` 的整段回放帧数（2 MiB 环形缓冲实测
 * 601 帧），否则窗格挂载前整段回放会被当成洪峰裁掉前缀；字节预算 4 MiB 同样兜住
 * 2 MiB 回放，并限住海量极小帧的病态输入。
 */
const PENDING_FRAME_LIMIT = 4096;
const PENDING_BYTE_BUDGET = 4 * 1024 * 1024;
/** 与主终端 TERMINAL_MERGED_FLUSH_BYTES 同值：单次合并写上限 4 MiB。 */
const MERGED_FLUSH_BYTES = 4 * 1024 * 1024;

const decoder = new TextDecoder();

function controlText(state: string): string {
  if (state === "ssh-transport-disconnected") return "transport";
  if (state === "ssh-session-exited") return "exited";
  if (state === "ssh-session-killed") return "killed";
  return state || "exited";
}

/** 线格式：[stream:u8][sequence:u64 BE][data]；hi/lo 两个 u32 拼回，2^53 内精确。 */
function readFrameSequence(payload: Uint8Array): number {
  const view = new DataView(payload.buffer, payload.byteOffset + 1, 8);
  return view.getUint32(0, false) * 0x1_0000_0000 + view.getUint32(4, false);
}

export interface SplitFrameRouter {
  bindSession: (sessionId: string, internal: SplitPaneInternal) => void;
  unbindSession: (internal: SplitPaneInternal) => void;
  /** 替换会话/连接时丢弃该窗格解码器，下一次 bindSession 按新连接重建（流式 carry 不串味）。 */
  resetOutputDecoder: (internal: SplitPaneInternal) => void;
  acceptFrame: (sessionId: string, payload: Uint8Array) => void;
  /** 同步把 pending 里从 lastSequence+1 起连续可用的帧落到 xterm（mountPane 挂载后调用）。 */
  drain: (runtime: SplitPaneRuntime) => void;
  reset: () => void;
}

type MarkPaneClosed = (paneId: string, message: string, state?: string) => void;

/** 新建窗格运行时（useSplitPanes / useSplitPaneFill / useSplitGroup 共用同一份形状）。 */
export function createPaneRuntime(paneId: string): SplitPaneRuntime {
  return { paneId, lastSequence: 0, pending: new Map(), pendingBytes: 0, replayInFlight: false };
}

export function useSplitFrameRouter(
  markPaneClosed: MarkPaneClosed,
  createOutputDecoder?: (connectionId: string) => (data: Uint8Array) => Uint8Array,
): SplitFrameRouter {
  const sessionIndex = new Map<string, SplitPaneInternal>();
  const internalSession = new WeakMap<SplitPaneInternal, string>();
  const dirty = new Set<SplitPaneRuntime>();
  let drainHandle: number | null = null;

  function bindSession(sessionId: string, internal: SplitPaneInternal): void {
    const previous = internalSession.get(internal);
    if (previous && previous !== sessionId && sessionIndex.get(previous) === internal) {
      sessionIndex.delete(previous);
    }
    if (!sessionId) {
      internalSession.delete(internal);
      return;
    }
    // #374 每个窗格独立解码器：跨连接编码不同/多会话交错输出不能共用同一流式 carry。
    if (createOutputDecoder && !internal.runtime.decodeOutput) {
      internal.runtime.decodeOutput = createOutputDecoder(internal.record.connectionId);
    }
    sessionIndex.set(sessionId, internal);
    internalSession.set(internal, sessionId);
  }

  function unbindSession(internal: SplitPaneInternal): void {
    const previous = internalSession.get(internal);
    if (previous && sessionIndex.get(previous) === internal) sessionIndex.delete(previous);
    internalSession.delete(internal);
    internal.runtime.decodeOutput = undefined;
  }

  function resetOutputDecoder(internal: SplitPaneInternal): void {
    internal.runtime.decodeOutput = createOutputDecoder
      ? createOutputDecoder(internal.record.connectionId)
      : undefined;
  }

  function trimPending(runtime: SplitPaneRuntime): void {
    if (runtime.pending.size <= PENDING_FRAME_LIMIT && runtime.pendingBytes <= PENDING_BYTE_BUDGET) return;
    const seqs = [...runtime.pending.keys()].sort((a, b) => a - b);
    let dropped = 0;
    while (dropped < seqs.length && (runtime.pending.size > PENDING_FRAME_LIMIT || runtime.pendingBytes > PENDING_BYTE_BUDGET)) {
      const frame = runtime.pending.get(seqs[dropped]);
      runtime.pending.delete(seqs[dropped]);
      runtime.pendingBytes = Math.max(0, runtime.pendingBytes - (frame?.data.byteLength ?? 0));
      dropped += 1;
    }
    if (!dropped) return;
    // 丢掉的是序号最小的一段：把游标抬到剩余最小序号前一位，否则 drain 会永远
    // 卡在被丢弃的 lastSequence+1 上，后续帧全积压。
    const next = dropped < seqs.length ? seqs[dropped] : seqs[seqs.length - 1] + 1;
    runtime.lastSequence = Math.max(runtime.lastSequence, next - 1);
  }

  function drain(runtime: SplitPaneRuntime): void {
    if (!runtime.terminal || !runtime.pending.size) return;
    const batch: SplitPaneFrame[] = [];
    let frame = runtime.pending.get(runtime.lastSequence + 1);
    while (frame) {
      runtime.pending.delete(runtime.lastSequence + 1);
      runtime.pendingBytes = Math.max(0, runtime.pendingBytes - frame.data.byteLength);
      runtime.lastSequence += 1;
      batch.push(frame);
      frame = runtime.pending.get(runtime.lastSequence + 1);
    }
    if (!batch.length) return;
    // 控制帧逐条单独解码：相邻的 stream=2 帧若直接交给 mergeTerminalFrames 会被
    // 按相同 stream 拼成一段（"ssh-session-exitedssh-session-killed"），控制态串味。
    // 数据帧仍按连续段合并写，顺序与控制帧严格保持。
    let dataRun: SplitPaneFrame[] = [];
    const flushDataRun = () => {
      if (!dataRun.length) return;
      for (const segment of mergeTerminalFrames(dataRun, MERGED_FLUSH_BYTES)) {
        try {
          // #374：非 UTF-8 会话在渲染边界按窗格独立解码（utf-8 原引用透传，写入链零改动）。
          runtime.terminal?.write(runtime.decodeOutput ? runtime.decodeOutput(segment.data) : segment.data);
        } catch {
          /* 终端已释放：丢帧即可 */
        }
      }
      dataRun = [];
    };
    for (const frame of batch) {
      if (frame.stream === CONTROL_STREAM) {
        flushDataRun();
        const state = decoder.decode(frame.data);
        if (state !== "directory-tracking-unavailable") {
          markPaneClosed(runtime.paneId, controlText(state), state);
        }
        continue;
      }
      dataRun.push(frame);
    }
    flushDataRun();
  }

  function flushScheduled(): void {
    const runtimes = [...dirty];
    dirty.clear();
    for (const runtime of runtimes) drain(runtime);
  }

  function schedule(runtime: SplitPaneRuntime): void {
    // 未挂载：帧留在 pending，等 mountPane 后 drain 同步补写。
    if (!runtime.terminal) return;
    dirty.add(runtime);
    if (drainHandle !== null) return;
    if (typeof document !== "undefined" && !document.hidden && typeof requestAnimationFrame === "function") {
      drainHandle = requestAnimationFrame(() => {
        drainHandle = null;
        flushScheduled();
      });
    } else {
      drainHandle = window.setTimeout(() => {
        drainHandle = null;
        flushScheduled();
      }, 0);
    }
  }

  function acceptFrame(sessionId: string, payload: Uint8Array): void {
    if (!sessionId) return;
    const internal = sessionIndex.get(sessionId);
    if (!internal) return;
    if (payload.length < 9) return;
    const runtime = internal.runtime;
    const sequence = readFrameSequence(payload);
    if (sequence <= runtime.lastSequence) return;
    if (runtime.pending.has(sequence)) return;
    const data = payload.slice(9);
    runtime.pending.set(sequence, { stream: payload[0], data });
    runtime.pendingBytes += data.byteLength;
    trimPending(runtime);
    schedule(runtime);
  }

  function reset(): void {
    sessionIndex.clear();
    dirty.clear();
  }

  return { bindSession, unbindSession, resetOutputDecoder, acceptFrame, drain, reset };
}