// @vitest-environment happy-dom
import { describe, expect, it } from "vitest";
import { mount } from "@vue/test-utils";
import MonitorThresholdMenu from "./MonitorThresholdMenu.vue";
import { DEFAULT_MONITOR_THRESHOLDS } from "../lib/monitorHealth";

const t = (key: string) => key;

function mountMenu() {
  return mount(MonitorThresholdMenu, {
    props: { thresholds: { ...DEFAULT_MONITOR_THRESHOLDS }, t },
  });
}

describe("MonitorThresholdMenu", () => {
  it("opens the popover from the toolbar button", async () => {
    const wrapper = mountMenu();
    expect(wrapper.find('[data-testid="monitor-thresholds-popover"]').exists()).toBe(false);
    await wrapper.get('[data-testid="monitor-thresholds"]').trigger("click");
    expect(wrapper.find('[data-testid="monitor-thresholds-popover"]').exists()).toBe(true);
  });

  it("clamps and emits a normalized threshold update", async () => {
    const wrapper = mountMenu();
    await wrapper.get('[data-testid="monitor-thresholds"]').trigger("click");
    const cpu = wrapper.get('[data-testid="monitor-threshold-cpu"]');
    await cpu.setValue(120);
    await cpu.trigger("change");
    const updates = wrapper.emitted("update") ?? [];
    expect(updates.at(-1)?.[0]).toEqual({ cpuPct: 100, memPct: 90, diskPct: 90 });
  });

  it("emits reset", async () => {
    const wrapper = mountMenu();
    await wrapper.get('[data-testid="monitor-thresholds"]').trigger("click");
    await wrapper.get('[data-testid="monitor-threshold-reset"]').trigger("click");
    expect(wrapper.emitted("reset")).toHaveLength(1);
  });
});
