import { describe, expect, it } from "vitest";
import {
  applyRelayProgress,
  formatRelayBytes,
  formatRelaySpeed,
  joinRemotePath,
  mergeRelayTasks,
  relayPercent,
  relayPlanError,
  relaySpeed,
  type RelayTask,
} from "./hostTransfer";

function task(overrides: Partial<RelayTask> = {}): RelayTask {
  return {
    taskId: "t1",
    kind: "file",
    sourceConnectionId: "src",
    targetConnectionId: "dst",
    sourcePath: "/srv/app.log",
    targetDir: "/backup",
    fileName: "app.log",
    size: 100,
    transferred: 0,
    status: "running",
    startedAt: 1,
    ...overrides,
  };
}

describe("relayPlanError", () => {
  const valid = {
    sourceConnectionId: "src",
    sourcePath: "/srv/app.log",
    targetConnectionId: "dst",
    targetDir: "/backup",
  };

  it("accepts a valid plan", () => {
    expect(relayPlanError(valid)).toBeNull();
  });

  it("requires endpoints and paths", () => {
    expect(relayPlanError({ ...valid, sourceConnectionId: "" })).toBe("monitor.transferSourceRequired");
    expect(relayPlanError({ ...valid, sourcePath: "  " })).toBe("monitor.transferSourcePathRequired");
    expect(relayPlanError({ ...valid, targetConnectionId: "" })).toBe("monitor.transferTargetRequired");
    expect(relayPlanError({ ...valid, targetDir: "" })).toBe("monitor.transferTargetDirRequired");
    expect(relayPlanError({ ...valid, sourcePath: "/" })).toBe("monitor.transferSourcePathRequired");
  });

  it("rejects same host, relative paths and .. segments", () => {
    expect(relayPlanError({ ...valid, targetConnectionId: "src" })).toBe("monitor.transferSameHost");
    expect(relayPlanError({ ...valid, sourcePath: "srv/app.log" })).toBe("monitor.transferAbsolutePath");
    expect(relayPlanError({ ...valid, targetDir: "/backup/../etc" })).toBe("monitor.transferRelativeSegments");
  });
});

describe("joinRemotePath", () => {
  it("normalizes slashes around the root", () => {
    expect(joinRemotePath("/", "app.log")).toBe("/app.log");
    expect(joinRemotePath("/backup/", "app.log")).toBe("/backup/app.log");
    expect(joinRemotePath("/backup", "/app.log")).toBe("/backup/app.log");
  });
});

describe("mergeRelayTasks", () => {
  it("keeps terminal states against stale running updates", () => {
    const merged = mergeRelayTasks(
      [task({ taskId: "a", status: "completed", startedAt: 2 })],
      [task({ taskId: "a", status: "running", startedAt: 2 }), task({ taskId: "b", status: "running", startedAt: 1 })],
    );
    expect(merged.map((entry) => [entry.taskId, entry.status])).toEqual([
      ["a", "completed"],
      ["b", "running"],
    ]);
  });

  it("sorts newest first and lets terminal updates replace running rows", () => {
    const merged = mergeRelayTasks(
      [task({ taskId: "a", status: "running", startedAt: 1 })],
      [task({ taskId: "a", status: "failed", startedAt: 1 })],
    );
    expect(merged[0].status).toBe("failed");
  });
});

describe("applyRelayProgress", () => {
  it("merges progress into an existing row without dropping endpoint fields", () => {
    const merged = applyRelayProgress([task({ taskId: "a", transferred: 10 })], {
      taskId: "a",
      // Wire event carries the task-family discriminator; the row type does not.
      kind: "relay" as unknown as RelayTask["kind"],
      transferred: 40,
      status: "completed",
    });
    expect(merged[0]).toMatchObject({
      taskId: "a",
      kind: "file",
      sourcePath: "/srv/app.log",
      transferred: 40,
      status: "completed",
    });
  });

  it("creates a placeholder row for an unseen task", () => {
    const merged = applyRelayProgress([], { taskId: "new", kind: "dir", status: "running", transferred: 5 });
    expect(merged[0]).toMatchObject({ taskId: "new", transferred: 5, status: "running", kind: "dir" });
  });

  it("never reopens a terminal row with a late running event", () => {
    const completed = [task({ taskId: "a", status: "completed", transferred: 100 })];
    const merged = applyRelayProgress(completed, { taskId: "a", status: "running", transferred: 5 });
    expect(merged[0]).toMatchObject({ status: "completed", transferred: 100 });
  });
});

describe("relayPercent and formatting", () => {
  it("clamps percentages and handles unknown sizes", () => {
    expect(relayPercent({ size: 0, transferred: 10 })).toBeNull();
    expect(relayPercent({ size: 100, transferred: 50 })).toBe(50);
    expect(relayPercent({ size: 100, transferred: 200 })).toBe(100);
  });

  it("formats byte counts", () => {
    expect(formatRelayBytes(0)).toBe("0 B");
    expect(formatRelayBytes(512)).toBe("512 B");
    expect(formatRelayBytes(1536)).toBe("1.5 KiB");
    expect(formatRelayBytes(1024 * 1024)).toBe("1.0 MiB");
  });
});

describe("relaySpeed", () => {
  it("computes bytes per second between two samples", () => {
    expect(relaySpeed({ transferred: 100, at: 1_000 }, 300, 3_000)).toBe(100);
    expect(relaySpeed({ transferred: 0, at: 0 }, 1024 * 1024, 4_000)).toBe(256 * 1024);
  });

  it("returns zero without a previous sample, on clock skew or byte reset", () => {
    expect(relaySpeed(undefined, 100, 1_000)).toBe(0);
    expect(relaySpeed({ transferred: 100, at: 2_000 }, 200, 2_000)).toBe(0);
    expect(relaySpeed({ transferred: 100, at: 2_000 }, 50, 3_000)).toBe(0);
  });
});

describe("formatRelaySpeed", () => {
  it("formats rates and hides unknown ones", () => {
    expect(formatRelaySpeed(undefined)).toBe("");
    expect(formatRelaySpeed(0)).toBe("");
    expect(formatRelaySpeed(1536)).toBe("1.5 KiB/s");
    expect(formatRelaySpeed(1024 * 1024)).toBe("1.0 MiB/s");
  });
});
