// @vitest-environment happy-dom
import { describe, expect, it } from "vitest";
import { mount } from "@vue/test-utils";
import MonitorBulkCommandDialog from "./MonitorBulkCommandDialog.vue";
import type { MonitorConnectionRow } from "../lib/monitorProtocol";
import type { MultiExecResult } from "../lib/multiExec";

const t = (key: string, values?: Record<string, string | number>) =>
  values ? `${key}:${JSON.stringify(values)}` : key;

const hosts: MonitorConnectionRow[] = [
  { id: "a", name: "host-a", dbType: "ssh", connected: true },
  { id: "b", name: "host-b", dbType: "ssh", connected: true },
];

function mountDialog(overrides: Record<string, unknown> = {}) {
  return mount(MonitorBulkCommandDialog, {
    props: {
      hosts,
      targetIds: ["a", "b"],
      command: "uptime",
      confirmDestructive: false,
      running: false,
      tooLong: false,
      canRun: true,
      result: null,
      error: "",
      t,
      ...overrides,
    },
  });
}

describe("MonitorBulkCommandDialog", () => {
  it("renders targets and emits command edits, removal and run", async () => {
    const wrapper = mountDialog();
    expect(wrapper.get('[data-testid="monitor-bulk-exec-targets"]').text()).toContain("host-a");
    await wrapper.get('[data-testid="monitor-bulk-exec-command"]').setValue("df -h");
    expect(wrapper.emitted("update:command")?.[0]).toEqual(["df -h"]);
    await wrapper.get('[data-testid="monitor-bulk-exec-remove-a"]').trigger("click");
    expect(wrapper.emitted("remove-target")?.[0]).toEqual(["a"]);
    await wrapper.get('[data-testid="monitor-bulk-exec-run"]').trigger("click");
    expect(wrapper.emitted("run")).toHaveLength(1);
  });

  it("shows the too-long warning and disables run", () => {
    const wrapper = mountDialog({ tooLong: true, canRun: false });
    expect(wrapper.find('[data-testid="monitor-bulk-exec-too-long"]').exists()).toBe(true);
    expect(wrapper.get('[data-testid="monitor-bulk-exec-run"]').attributes("disabled")).toBeDefined();
  });

  it("renders per-host results, failures and truncation notes", () => {
    const result: MultiExecResult = {
      runs: [
        { connectionId: "a", success: true, exitCode: 0, output: "up 3 days", durationMs: 12 },
        { connectionId: "b", success: false, error: "No live SSH session", durationMs: 4 },
        { connectionId: "a", success: true, exitCode: 0, output: "x", truncated: true, durationMs: 9 },
      ],
      stoppedEarly: false,
    };
    const wrapper = mountDialog({ result });
    expect(wrapper.findAll('[data-testid="monitor-bulk-exec-result-row"]')).toHaveLength(3);
    expect(wrapper.text()).toContain("monitor.bulkExecSummary");
    expect(wrapper.text()).toContain("No live SSH session");
    expect(wrapper.text()).toContain("monitor.bulkExecTruncated");
  });

  it("emits confirm toggles and close", async () => {
    const wrapper = mountDialog();
    await wrapper.get('[data-testid="monitor-bulk-exec-confirm"]').setValue(true);
    expect(wrapper.emitted("update:confirmDestructive")?.[0]).toEqual([true]);
    await wrapper.get('[data-testid="monitor-bulk-exec-close"]').trigger("click");
    expect(wrapper.emitted("close")).toHaveLength(1);
  });
});
