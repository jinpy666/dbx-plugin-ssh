// @vitest-environment happy-dom
// 连接信息弹层的延迟 + 连接耗时分解行（#328 / #326）。
import { describe, expect, it } from "vitest";
import { mount } from "@vue/test-utils";
import ConnectionLatencyInfoRows from "./ConnectionLatencyInfoRows.vue";

const t = (key: string, values?: Record<string, string | number>) =>
  values ? `${key}:${Object.values(values).join(",")}` : key;

const base = {
  row: { connectionId: "c1", state: "ok" as const, rttMs: 31 },
  unsupported: false,
  legacyText: "–",
  legacyFailed: false,
  canMeasure: true,
  phases: [
    { name: "tcp_kex_hostkey", tookMs: 21, atMs: 21 },
    { name: "auth", tookMs: 22, atMs: 63 },
    { name: "first_remote_output", tookMs: 0, atMs: 95 },
  ],
  t,
};

describe("ConnectionLatencyInfoRows", () => {
  it("shows the auto-refreshed badge and the timing breakdown on a current sidecar", () => {
    const wrapper = mount(ConnectionLatencyInfoRows, { props: base });
    expect(wrapper.get("[data-testid='latency-badge']").text()).toBe("31 ms");
    expect(wrapper.find("button").exists()).toBe(false);
    const items = wrapper.findAll("[data-testid='connect-timings'] li").map((li) => li.text());
    expect(items).toEqual([
      "connectTimings.tcp_kex_hostkeyconnectTimings.tookMs:21",
      "connectTimings.authconnectTimings.tookMs:22",
      "connectTimings.first_remote_outputconnectTimings.atMs:95",
    ]);
  });

  it("shows — for a dropped connection", () => {
    const wrapper = mount(ConnectionLatencyInfoRows, {
      props: { ...base, row: { connectionId: "c1", state: "disconnected" as const, rttMs: null } },
    });
    expect(wrapper.get("[data-testid='latency-badge']").text()).toBe("—");
  });

  it("falls back to the manual echo measurement on a legacy sidecar", async () => {
    const wrapper = mount(ConnectionLatencyInfoRows, { props: { ...base, unsupported: true, legacyText: "12 ms" } });
    expect(wrapper.find("[data-testid='latency-badge']").exists()).toBe(false);
    expect(wrapper.text()).toContain("12 ms");
    await wrapper.get("button").trigger("click");
    expect(wrapper.emitted("measure")).toHaveLength(1);
  });

  it("explains when a session carries no timing data", () => {
    const wrapper = mount(ConnectionLatencyInfoRows, { props: { ...base, phases: [] } });
    expect(wrapper.get("[data-testid='connect-timings']").text()).toBe("connectTimings.empty");
  });
});
