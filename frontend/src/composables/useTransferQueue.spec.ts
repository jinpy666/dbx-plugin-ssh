// @vitest-environment happy-dom
// issue #272 回归守卫：上传占位卡。start RPC（exists/rename-unique/upload-
// start 多次往返 + 大文件压缩决策）落地前面板必须有「排队中」占位卡——
// 100M+ 文件拖入后不再是一段空白等待。占位卡三条出路都不得遗留 pending 卡：
// 转正（真任务卡顶替且 joinedAt 延续，活跃区排序稳定）、重复目标放弃、start 抛错。
import { ref } from "vue";
import { describe, expect, it, vi } from "vitest";
import { useTransferQueue } from "./useTransferQueue";

/** 挂载最小上传队列：invoke 桩按方法分发，未注册方法一律 resolve(undefined)。 */
function mountQueue(handlers: Record<string, (...args: unknown[]) => Promise<unknown>> = {}, overrides?: { duplicateProceed?: boolean; duplicateError?: string; duplicateName?: string }) {
  const invoke = vi.fn((method: string, ...rest: unknown[]) => {
    const handler = handlers[method];
    if (!handler) return Promise.resolve(undefined);
    return handler(...rest);
  });
  const sendBinary = vi.fn(async () => {});
  (window as unknown as { dbxPlugin: { invoke: typeof invoke; sendBinary: typeof sendBinary } }).dbxPlugin = { invoke, sendBinary };
  return useTransferQueue({
    t: (key) => key,
    session: ref({ sessionId: "s1" }),
    currentPath: ref("/root"),
    panelSurface: ref(false),
    resolveUploadDuplicateName: async () => {
      if (overrides?.duplicateError) throw new Error(overrides.duplicateError);
      return { proceed: overrides?.duplicateProceed ?? true, name: overrides?.duplicateName ?? "a.bin" };
    },
    joinRemote: (parent: string, name: string) => `${parent}/${name}`,
    writeU64: () => {},
    syncPrefs: () => {},
    showError: vi.fn(),
    refreshTransferHistory: async () => {},
    refreshResumableUploads: async () => {},
    sudoUpload: () => false,
  });
}

const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

function pendingKeyOf(queue: ReturnType<typeof useTransferQueue>): string | undefined {
  return Object.keys(queue.transferTasks).find((key) => key.startsWith("pending-upload-"));
}

describe("uploadSource 占位卡 (#272)", () => {
  it("start 落地前就有排队占位卡；转正后占位卡消失、joinedAt 延续", async () => {
    let settleStart!: (value: { taskId: string; chunkSize: number }) => void;
    const started = new Promise<{ taskId: string; chunkSize: number }>((resolve) => {
      settleStart = resolve;
    });
    const queue = mountQueue({
      "sftp/upload/start": () => started,
      // size=0 跳过分片循环；finish 交后台推送后由测试注入终态事件结算。
      "sftp/upload/finish": async () => undefined,
    });
    const pending = queue.uploadSource("a.bin", 0, async () => new Uint8Array(0));
    await flush();
    const key = pendingKeyOf(queue);
    expect(key).toBeDefined();
    const joinedAt = queue.transferTasks[key!].joinedAt;
    // #352：占位卡从一开始就声明 staging 相位，面板走不定态进度条（不显示
    // 0%），本地缓冲被误读成第一轮 0→100 的入口就此消失。
    expect(queue.transferTasks[key!]).toMatchObject({ direction: "upload", fileName: "a.bin", status: "queued", phase: "staging", transferred: 0, staged: 0 });
    settleStart({ taskId: "t1", chunkSize: 512 });
    await flush();
    expect(pendingKeyOf(queue)).toBeUndefined();
    expect(queue.transferTasks.t1).toMatchObject({ fileName: "a.bin", status: "queued", phase: "staging" });
    expect(queue.transferTasks.t1.joinedAt).toBe(joinedAt);
    queue.updateTransfer({ taskId: "t1", status: "completed", transferred: 0 });
    await expect(pending).resolves.toBe(true);
  });

  it("重复目标放弃时移除占位卡", async () => {
    const queue = mountQueue({}, { duplicateProceed: false });
    await expect(queue.uploadSource("a.bin", 10, async () => new Uint8Array(0))).resolves.toBe(false);
    expect(pendingKeyOf(queue)).toBeUndefined();
  });

  it("start 抛错时移除占位卡并把错误原样抛出", async () => {
    const queue = mountQueue({
      "sftp/upload/start": async () => {
        throw new Error("start boom");
      },
    });
    await expect(queue.uploadSource("a.bin", 10, async () => new Uint8Array(0))).rejects.toThrow("start boom");
    expect(pendingKeyOf(queue)).toBeUndefined();
  });

  it("duplicate preflight throw (forceAsk) removes the pending placeholder and rethrows", async () => {
    const queue = mountQueue({}, { duplicateError: "stat failed" });
    await expect(queue.uploadSource("a.bin", 10, async () => new Uint8Array(0))).rejects.toThrow("stat failed");
    expect(pendingKeyOf(queue)).toBeUndefined();
  });

  it("start 落地后任务卡带上传落点路径且事件透传不丢（issue #370）", async () => {
    const queue = mountQueue({
      "sftp/upload/start": async () => ({ taskId: "t-rp", chunkSize: 512 }),
      "sftp/upload/finish": async () => undefined,
    });
    const pending = queue.uploadSource("a.bin", 0, async () => new Uint8Array(0), undefined, "/srv/dist");
    await flush();
    expect(queue.transferTasks["t-rp"]).toMatchObject({ fileName: "a.bin", remotePath: "/srv/dist/a.bin" });
    // 进度/终态事件从不携带 remotePath：透传首见值，改名与目录不因事件被抹掉。
    queue.updateTransfer({ taskId: "t-rp", status: "completed", transferred: 0, fileName: "renamed.bin" });
    expect(queue.transferTasks["t-rp"].remotePath).toBe("/srv/dist/a.bin");
    await expect(pending).resolves.toBe(true);
  });

  it("同名让位改名后落点路径反映让位后的名字（issue #370）", async () => {
    const queue = mountQueue({
      "sftp/upload/start": async () => ({ taskId: "t-yw", chunkSize: 512 }),
      "sftp/upload/finish": async () => undefined,
    }, { duplicateName: "a(1).bin" });
    const pending = queue.uploadSource("a.bin", 0, async () => new Uint8Array(0), undefined, "/root");
    await flush();
    expect(queue.transferTasks["t-yw"]).toMatchObject({ fileName: "a(1).bin", remotePath: "/root/a(1).bin" });
    queue.updateTransfer({ taskId: "t-yw", status: "completed", transferred: 0 });
    await expect(pending).resolves.toBe(true);
  });

  it("displayName 替代隐藏归档名展示在任务卡上（文件夹整包，W06）", async () => {
    const queue = mountQueue({
      "sftp/upload/start": async () => ({ taskId: "t2", chunkSize: 512 }),
      "sftp/upload/finish": async () => undefined,
    });
    const pending = queue.uploadSource(".sshx-upload-docs-x.tar", 0, async () => new Uint8Array(0), undefined, "/root", { duplicatePreCheckedAbsent: true, displayName: "docs", displayFolder: true });
    await flush();
    expect(queue.transferTasks.t2).toMatchObject({ fileName: "docs", displayName: "docs", displayFolder: true });
    // 终态/进度事件携带隐藏归档文件名时不得覆盖任务卡展示名。
    queue.updateTransfer({ taskId: "t2", status: "completed", transferred: 0, fileName: ".sshx-upload-docs-x.tar" });
    expect(queue.transferTasks.t2.fileName).toBe("docs");
    await expect(pending).resolves.toBe(true);
  });
});

// ---------------------------------------------------------------------------
// issue #305：小文件上传「一直卡着没动静，过很久才显示成功」——终态 progress
// 事件或分片 ACK 事件在宿主桥上丢失时，兜底轮询的时间常数收敛：
// 完成 watchdog 从固定 15s 改为 1s 起步逐级退避；分片 ACK 等待器从一次性
// 30s 改为 3s 起步的状态轮询阶梯（大分片慢链路不误伤：轮询只在 ACK 缺席时
// 发生，且 transferred 达标即放行）。
// ---------------------------------------------------------------------------

describe("跨主机互传事件隔离", () => {
  it("relay 进度不会生成上传占位卡或打开传输浮窗", () => {
    const queue = mountQueue();
    queue.updateTransfer({
      taskId: "relay-1",
      kind: "relay",
      direction: "relay",
      status: "running",
      transferred: 5,
      size: 10,
    });
    expect(queue.transferTasks["relay-1"]).toBeUndefined();
    expect(queue.activeTransfers.value).toBe(0);
    expect(queue.transferPanelOpen.value).toBe(false);
  });
});

describe("兜底轮询时间常数 (#305)", () => {
  const tick = (ms: number) => vi.advanceTimersByTimeAsync(ms);

  it("完成事件丢失时 watchdog 首轮 1s 即轮询状态并结算", async () => {
    vi.useFakeTimers();
    try {
      let finished = false;
      let statusPolls = 0;
      const queue = mountQueue({
        "sftp/upload/start": async () => ({ taskId: "t1", chunkSize: 512 }),
        "sftp/upload/finish": async () => {
          finished = true;
          return undefined;
        },
        "sftp/transfer/status": async () => {
          statusPolls += 1;
          return { transferred: 0, status: finished ? "completed" : "running" };
        },
      });
      const pending = queue.uploadSource("a.bin", 0, async () => new Uint8Array(0));
      await tick(0);
      // 模拟终态事件丢失：不喂 updateTransfer，只靠 watchdog 兜底
      await tick(1_000);
      expect(statusPolls).toBe(1);
      await expect(pending).resolves.toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("watchdog 逐级退避：1s→2s，未终态继续等", async () => {
    vi.useFakeTimers();
    try {
      let statusPolls = 0;
      const pollTimes: number[] = [];
      const queue = mountQueue({
        "sftp/upload/start": async () => ({ taskId: "t1", chunkSize: 512 }),
        "sftp/upload/finish": async () => undefined,
        "sftp/transfer/status": async () => {
          statusPolls += 1;
          pollTimes.push(Date.now());
          return { transferred: 0, status: statusPolls >= 2 ? "completed" : "running" };
        },
      });
      const pending = queue.uploadSource("a.bin", 0, async () => new Uint8Array(0));
      await tick(0);
      await tick(1_000);
      await tick(2_000);
      expect(pollTimes).toHaveLength(2);
      expect(pollTimes[1]! - pollTimes[0]!).toBe(2_000);
      await expect(pending).resolves.toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("分片 ACK 丢失时 3s 状态轮询兜底继续传输（原实现要等满 30s）", async () => {
    vi.useFakeTimers();
    try {
      let finished = false;
      let statusPolls = 0;
      const queue = mountQueue({
        "sftp/upload/start": async () => ({ taskId: "t1", chunkSize: 512 }),
        "sftp/upload/finish": async () => {
          finished = true;
          return undefined;
        },
        "sftp/transfer/status": async () => {
          statusPolls += 1;
          return { transferred: 8, status: finished ? "completed" : "running" };
        },
      });
      const pending = queue.uploadSource("a.bin", 8, async () => new Uint8Array(8));
      await tick(0);
      await tick(3_000);
      // 3s 内状态轮询已兜底 ACK 缺席，无需等满 30s
      expect(statusPolls).toBe(1);
      await tick(1_000);
      await expect(pending).resolves.toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("ACK 缺席兜底轮询期间外显「确认滞后」标记，结算即清除（#237）", async () => {
    vi.useFakeTimers();
    try {
      let finished = false;
      let transferred = 0;
      const queue = mountQueue({
        "sftp/upload/start": async () => ({ taskId: "t1", chunkSize: 512 }),
        "sftp/upload/finish": async () => {
          finished = true;
          return undefined;
        },
        "sftp/transfer/status": async () => ({ transferred, status: finished ? "completed" : "running" }),
      });
      const pending = queue.uploadSource("a.bin", 8, async () => new Uint8Array(8));
      await tick(0);
      // ACK 事件缺席但兜底轮询未触发：卡片不应提前报滞后
      expect(queue.transferTasks["t1"]?.ackLagging).toBeUndefined();
      await tick(3_000);
      // 兜底轮询触发且 spool 尚未推进：串行停等链路上的静默卡住变成可感知状态
      expect(queue.transferTasks["t1"]?.ackLagging).toBe(true);
      transferred = 8;
      await tick(8_000);
      await tick(1_000);
      await expect(pending).resolves.toBe(true);
      // 等待器结算（兜底轮询放行）即清除标记
      expect(queue.transferTasks["t1"]?.ackLagging).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });
});

// ---------------------------------------------------------------------------
// 上传在途窗口：逐片停等（发一片、等 ack、再发）让每片都付一整圈
// webview→宿主→sidecar→事件回程的往返。窗口 3 片内不等 ack，满了才等最老
// 一片；ACK 是累计的，可能先于等待器登记到达；sidecar 拒收事件在窗口未满、
// 没有等待器时到达也不能丢。
// ---------------------------------------------------------------------------

describe("上传在途窗口", () => {
  const tick = (ms: number) => vi.advanceTimersByTimeAsync(ms);
  const CHUNK = 256;
  const dbxPlugin = () => (window as unknown as { dbxPlugin: { sendBinary: ReturnType<typeof vi.fn> } }).dbxPlugin;

  function mountWindowedQueue(onFinish?: () => void) {
    return mountQueue({
      "sftp/upload/start": async () => ({ taskId: "t1", chunkSize: CHUNK }),
      "sftp/upload/finish": async () => {
        onFinish?.();
        return undefined;
      },
      "sftp/transfer/status": async () => ({ transferred: 0, status: "running" }),
    });
  }

  it("窗口内不等 ACK：未确认时恰好发出 3 片，ACK 推进窗口后才继续", async () => {
    vi.useFakeTimers();
    try {
      let finished = false;
      const queue = mountWindowedQueue(() => {
        finished = true;
      });
      const total = CHUNK * 12;
      const pending = queue.uploadSource("a.bin", total, async (_offset, length) => new Uint8Array(length));
      await tick(0);
      // 一个 ACK 都没来：窗口 3 片发满即停（第 4 片在等最老一片的确认）。
      expect(dbxPlugin().sendBinary).toHaveBeenCalledTimes(3);
      queue.recordUploadAck("t1", CHUNK);
      await tick(0);
      expect(dbxPlugin().sendBinary).toHaveBeenCalledTimes(4);
      // 累计 ACK 覆盖到第 8 片：已确认的片全部放行（窗口 3 连发至第 11 片），
      // 第 12 片要等累计 ACK 追到第 9 片。
      queue.recordUploadAck("t1", CHUNK * 8);
      await tick(0);
      expect(dbxPlugin().sendBinary).toHaveBeenCalledTimes(11);
      queue.recordUploadAck("t1", total);
      await tick(0);
      expect(dbxPlugin().sendBinary).toHaveBeenCalledTimes(12);
      expect(finished).toBe(true);
      // 后续 completion watchdog 不在本用例范围：丢弃悬挂的 promise。
      pending.catch(() => undefined);
    } finally {
      vi.useRealTimers();
    }
  });

  it("窗口未满时到达的 sidecar 拒收：下一片发出前就中止，不再继续灌", async () => {
    vi.useFakeTimers();
    try {
      const queue = mountWindowedQueue();
      let sends = 0;
      dbxPlugin().sendBinary = vi.fn(async () => {
        sends += 1;
        // 第 2 片被 sidecar 拒收；此刻窗口远未满、没有任何等待器登记。
        if (sends === 2) queue.recordUploadFailure("t1", Object.assign(new Error("offset mismatch"), { code: "upload-append-failed" }));
      });
      const pending = queue.uploadSource("a.bin", CHUNK * 20, async (_offset, length) => new Uint8Array(length));
      const outcome = expect(pending).rejects.toMatchObject({ code: "upload-append-failed" });
      await tick(0);
      await outcome;
      expect(sends).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("续传重用同 taskId 时不继承残留 failed 终态，避免 completionWatch 误杀新任务（#352 P1）", async () => {
    vi.useFakeTimers();
    try {
      let cancelled = 0;
      const queue = mountQueue({
        "sftp/upload/start": async () => ({ taskId: "resumed-1", chunkSize: 512, resumeOffset: 8 }),
        "sftp/upload/finish": async () => undefined,
        "sftp/transfer/cancel": async () => { cancelled += 1; return undefined; },
        "sftp/transfer/status": async () => ({ transferred: 8, status: "completed" }),
      });
      // 模拟 sidecar 重启后 reconcileActiveTransfers 留下的同 taskId failed 行。
      queue.transferTasks["resumed-1"] = {
        taskId: "resumed-1",
        direction: "upload",
        fileName: "a.bin",
        size: 8,
        transferred: 0,
        status: "failed",
        error: "stale failure",
      };
      const pending = queue.uploadSource(
        "a.bin",
        8,
        async () => new Uint8Array(0),
        { taskId: "resumed-1", remotePath: "/tmp/a.bin" },
      );
      await tick(0);
      expect(queue.transferTasks["resumed-1"]?.status).toBe("running");
      expect(queue.transferTasks["resumed-1"]?.phase).toBe("staging");
      await tick(1_000);
      await expect(pending).resolves.toBe(true);
      expect(cancelled).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});
