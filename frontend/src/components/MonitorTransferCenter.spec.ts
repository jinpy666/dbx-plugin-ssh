// @vitest-environment happy-dom
import { describe, expect, it } from "vitest";
import { mount } from "@vue/test-utils";
import MonitorTransferCenter from "./MonitorTransferCenter.vue";
import type { RelayTask } from "../lib/hostTransfer";
import type { TransferHistoryEntry } from "../lib/transferHistory";

const t = (key: string) => key;

function task(overrides: Partial<RelayTask> = {}): RelayTask {
  return {
    taskId: "t1",
    kind: "file",
    sourceConnectionId: "src",
    targetConnectionId: "dst",
    sourcePath: "/srv/app.log",
    targetDir: "/backup",
    fileName: "app.log",
    size: 1024,
    transferred: 512,
    status: "running",
    startedAt: 1,
    ...overrides,
  };
}

function entry(overrides: Partial<TransferHistoryEntry> = {}): TransferHistoryEntry {
  return {
    taskId: "u1",
    direction: "upload",
    fileName: "local.bin",
    size: 2048,
    transferred: 2048,
    status: "completed",
    ...overrides,
  };
}

function mountCenter(
  tasks: RelayTask[],
  history: RelayTask[] = [],
  extra: { speeds?: Record<string, number>; fileHistory?: TransferHistoryEntry[] } = {},
) {
  return mount(MonitorTransferCenter, { props: { tasks, history, t, ...extra } });
}

describe("MonitorTransferCenter", () => {
  it("renders active progress and emits cancel", async () => {
    const wrapper = mountCenter([task()]);
    expect(wrapper.get('[data-testid="monitor-transfer-active-row"]').text()).toContain("app.log");
    expect(wrapper.get('[role="progressbar"]').attributes("aria-valuenow")).toBe("50");
    await wrapper.get('[data-testid="monitor-transfer-cancel"]').trigger("click");
    expect(wrapper.emitted("cancel")?.[0]).toEqual(["t1"]);
  });

  it("emits retry only for failed rows", async () => {
    const wrapper = mountCenter([task({ status: "completed" }), task({ taskId: "t2", status: "failed", error: "denied" })]);
    const retry = wrapper.findAll('[data-testid="monitor-transfer-retry"]');
    expect(retry).toHaveLength(1);
    await retry[0].trigger("click");
    expect((wrapper.emitted("retry")?.[0]?.[0] as RelayTask).taskId).toBe("t2");
    expect(wrapper.text()).toContain("denied");
  });

  it("renders history rows and the empty state", () => {
    const wrapper = mountCenter([], [task({ status: "completed" })]);
    expect(wrapper.findAll('[data-testid="monitor-transfer-history-row"]')).toHaveLength(1);

    const empty = mountCenter([]);
    expect(empty.text()).toContain("monitor.transferEmpty");
  });

  it("shows the sampled rate for active rows only", () => {
    const wrapper = mountCenter([task({ taskId: "t1" }), task({ taskId: "t2", status: "completed" })], [], {
      speeds: { t2: 1024 },
    });
    expect(wrapper.findAll('[data-testid="monitor-transfer-speed"]')).toHaveLength(0);

    const running = mountCenter([task({ taskId: "t1" })], [], { speeds: { t1: 1536 } });
    expect(running.get('[data-testid="monitor-transfer-speed"]').text()).toBe("1.5 KiB/s");
  });

  it("renders upload/download history in its own partition and counts it for the empty state", () => {
    const wrapper = mountCenter([], [], {
      fileHistory: [
        entry({ taskId: "u1", direction: "upload", status: "completed" }),
        entry({ taskId: "d1", direction: "download", status: "failed", error: "denied" }),
      ],
    });
    const rows = wrapper.findAll('[data-testid="monitor-transfer-file-history-row"]');
    expect(rows).toHaveLength(2);
    expect(rows[0].text()).toContain("monitor.transferUpload");
    expect(rows[1].text()).toContain("monitor.transferDownload");
    expect(rows[1].text()).toContain("denied");
    expect(wrapper.text()).toContain("monitor.transferFileHistory");
    expect(wrapper.text()).not.toContain("monitor.transferEmpty");
  });

  it("renders per-item failures and hides an empty finished section", () => {
    const failed = task({
      taskId: "t2",
      status: "failed",
      error: "2 item(s) failed; see the transfer center for details",
      failed: [
        { path: "blocked/child", error: "Permission denied" },
        { path: "a.", error: "Target already exists" },
      ],
    });
    const wrapper = mountCenter([failed]);
    const items = wrapper.findAll('[data-testid="monitor-transfer-failures"] li');
    expect(items).toHaveLength(2);
    expect(items[0].text()).toContain("blocked/child");
    expect(items[0].text()).toContain("Permission denied");
    expect(items[1].text()).toContain("a.");

    const running = mountCenter([task()]);
    expect(running.text()).not.toContain("monitor.transferFinished");
  });

  it("emits refresh and close", async () => {
    const wrapper = mountCenter([task()]);
    await wrapper.get('[data-testid="monitor-transfer-refresh"]').trigger("click");
    await wrapper.get('[data-testid="monitor-transfer-center-close"]').trigger("click");
    expect(wrapper.emitted("refresh")).toHaveLength(1);
    expect(wrapper.emitted("close")).toHaveLength(1);
  });
});
