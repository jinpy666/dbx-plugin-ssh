import { describe, expect, it } from "vitest";
import { transferBarValue, transferBytesTitle, transferPercent, transferShowsPercent, transferShownBytes, transferStatusKey } from "./transferDisplay";
import type { TransferTask } from "./transferQueue";

function task(overrides: Partial<TransferTask>): TransferTask {
  return {
    taskId: "t1",
    sessionId: "s1",
    direction: "upload",
    fileName: "a.bin",
    size: 200,
    transferred: 50,
    status: "running",
    ...overrides,
  };
}

describe("transferPercent", () => {
  it("rounds the transferred share and caps at 100", () => {
    expect(transferPercent(task({}))).toBe(25);
    expect(transferPercent(task({ size: 300, transferred: 300 }))).toBe(100);
    expect(transferPercent(task({ size: 100, transferred: 500 }))).toBe(100);
  });

  it("treats a completed task without a size as done and others as zero", () => {
    expect(transferPercent(task({ size: 0, status: "completed" }))).toBe(100);
    expect(transferPercent(task({ size: 0, status: "running" }))).toBe(0);
  });
});

describe("transferBarValue", () => {
  it("returns undefined for local CPU/disk phases (indeterminate bar)", () => {
    for (const phase of ["staging", "compressing", "decompressing", "ready"] as const) {
      expect(transferBarValue(task({ phase }))).toBeUndefined();
    }
  });

  it("returns the real percent for network phases and phase-less tasks", () => {
    expect(transferBarValue(task({ phase: "uploading" }))).toBe(25);
    expect(transferBarValue(task({ phase: "transferring" }))).toBe(25);
    expect(transferBarValue(task({}))).toBe(25);
  });
});

describe("transferShowsPercent", () => {
  it("hides the percent label for indeterminate bar phases", () => {
    for (const phase of ["staging", "compressing", "decompressing", "ready"] as const) {
      expect(transferShowsPercent(task({ phase }))).toBe(false);
    }
  });

  it("shows the percent label for network phases and phase-less tasks", () => {
    for (const phase of ["uploading", "fetching", "transferring"] as const) {
      expect(transferShowsPercent(task({ phase }))).toBe(true);
    }
    expect(transferShowsPercent(task({}))).toBe(true);
  });

  it("agrees with the bar's determinate/indeterminate split", () => {
    for (const phase of ["staging", "compressing", "decompressing", "ready", "uploading", "fetching", "transferring"] as const) {
      expect(transferShowsPercent(task({ phase }))).toBe(transferBarValue(task({ phase })) !== undefined);
    }
  });
});

describe("transferShownBytes", () => {
  it("shows staged bytes for local staging/compressing phases", () => {
    expect(transferShownBytes(task({ phase: "staging", staged: 120 }))).toBe(120);
    expect(transferShownBytes(task({ phase: "compressing", staged: 80 }))).toBe(80);
    expect(transferShownBytes(task({ phase: "staging" }))).toBe(0);
  });

  it("shows transferred bytes otherwise", () => {
    expect(transferShownBytes(task({ phase: "uploading", staged: 120 }))).toBe(50);
    expect(transferShownBytes(task({}))).toBe(50);
  });
});

describe("transferStatusKey", () => {
  it("maps running staging tasks to the staging status label", () => {
    expect(transferStatusKey(task({ status: "running", phase: "staging" }))).toBe("staging");
  });

  it("labels each indeterminate local phase with its own status key, not as transferring", () => {
    // issue #352：压缩/解压/落盘就绪同样是本机准备段，进度条不定态；文案沿用
    // fork 0.1.7 的四段独立阶段键（缓冲中/压缩中/解压中/准备中），避免切换
    // 计数器的瞬间看起来像「又传了一遍」。
    for (const phase of ["staging", "compressing", "decompressing", "ready"] as const) {
      expect(transferStatusKey(task({ status: "running", phase }))).toBe(phase);
    }
  });

  it("keeps the raw status for network phases and terminal states", () => {
    expect(transferStatusKey(task({ status: "running", phase: "uploading" }))).toBe("running");
    expect(transferStatusKey(task({ status: "queued", phase: "staging" }))).toBe("queued");
    expect(transferStatusKey(task({ status: "completed", phase: "staging" }))).toBe("completed");
  });
});

describe("transferBytesTitle", () => {
  it("formats exact byte counts for the tooltip", () => {
    expect(transferBytesTitle(task({ size: 2048, transferred: 1024 }))).toBe("1,024 / 2,048 bytes");
    expect(transferBytesTitle(task({ size: 2048, staged: 1024, phase: "staging" }))).toBe("2,048 bytes");
    expect(transferBytesTitle(task({ size: 0 }))).toBeUndefined();
  });
});
