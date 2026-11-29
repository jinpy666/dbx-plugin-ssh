// @vitest-environment happy-dom
// Docker 资源页：四张指标卡（CPU/内存/网络/IO）、仪表盘偏移、两点以上才画
// 趋势、错误与空快照的就地提示。曲线算法本身由 metricsSparkline.spec 覆盖。
import { describe, expect, it } from "vitest";
import { mount } from "@vue/test-utils";
import DockerMonitorPane from "./DockerMonitorPane.vue";
import type { DockerStatsPoint, DockerStatsSnapshot } from "../lib/dockerStats";

const t = (key: string, values?: Record<string, string | number>) =>
  values ? `${key}|${JSON.stringify(values)}` : key;

function snapshot(overrides: Partial<DockerStatsSnapshot["stats"][number]> = {}): DockerStatsSnapshot {
  return {
    available: true,
    needsSudo: false,
    sampledAt: 1_000,
    stats: [
      {
        containerId: "3f2a1b4c5d6e",
        name: "web-1",
        cpuPercent: 25,
        memBytes: 512 * 1024 * 1024,
        memLimitBytes: 1024 * 1024 * 1024,
        memPercent: 50,
        netRxBytes: 100,
        netTxBytes: 20,
        netRxRate: 2048,
        netTxRate: 1024,
        blockReadBytes: 4096,
        blockWriteBytes: 2048,
        pids: 7,
        ...overrides,
      },
    ],
  };
}

const HISTORY: DockerStatsPoint[] = [
  { at: 1_000, cpuPercent: 10, memPercent: 40, netBytesPerSec: 512 },
  { at: 4_000, cpuPercent: 25, memPercent: 50, netBytesPerSec: 3072 },
];

function mountPane(props: Record<string, unknown> = {}) {
  return mount(DockerMonitorPane, {
    props: { t, snapshot: snapshot(), history: HISTORY, ...props },
  });
}

describe("DockerMonitorPane", () => {
  it("renders the four resource cards with formatted values", () => {
    const wrapper = mountPane();
    expect(wrapper.find('[data-test="docker-monitor-grid"]').exists()).toBe(true);
    const text = wrapper.text();
    expect(text).toContain("CPU");
    expect(text).toContain("25%");
    expect(text).toContain("MEM");
    expect(text).toContain("50%");
    expect(text).toContain("512 MiB");
    expect(text).toContain("NET");
    expect(text).toContain("2.0 KiB/s");
    expect(text).toContain("IO");
    expect(text).toContain("PIDs 7");
  });

  it("drives the gauges from the sample percentages", () => {
    const wrapper = mountPane();
    const offsets = wrapper.findAll(".docker-gauge-value").map((circle) => Number(circle.attributes("stroke-dashoffset")));
    expect(offsets).toHaveLength(2);
    expect(offsets[0]).toBeCloseTo(113.097 * 0.75, 2);
    expect(offsets[1]).toBeCloseTo(113.097 * 0.5, 2);
  });

  it("draws area trends once two samples exist", () => {
    const wrapper = mountPane();
    for (const key of ["cpu", "mem", "net"]) {
      const chart = wrapper.find(`[data-test="docker-trend-${key}"]`);
      expect(chart.exists()).toBe(true);
      const paths = chart.findAll("path");
      expect(paths).toHaveLength(2);
      expect(paths[0].attributes("d")?.startsWith("M ")).toBe(true);
      expect(paths[1].attributes("d")?.startsWith("M ")).toBe(true);
    }
  });

  it("hides trends with a single sample", () => {
    const wrapper = mountPane({ history: HISTORY.slice(0, 1) });
    expect(wrapper.find('[data-test="docker-trend-cpu"]').exists()).toBe(false);
  });

  it("shows the unavailable notice instead of cards on poll error", () => {
    const wrapper = mountPane({ error: "stats failed" });
    expect(wrapper.find('[data-test="docker-monitor-grid"]').exists()).toBe(false);
    expect(wrapper.text()).toContain("docker.statsUnavailable");
  });

  it("shows the unavailable notice for an empty snapshot", () => {
    const wrapper = mountPane({ snapshot: { ...snapshot(), stats: [] }, history: [] });
    expect(wrapper.find('[data-test="docker-monitor-grid"]').exists()).toBe(false);
    expect(wrapper.text()).toContain("docker.statsUnavailable");
  });

  it("marks hot CPU values", () => {
    const wrapper = mountPane({ snapshot: snapshot({ cpuPercent: 92 }) });
    expect(wrapper.find(".docker-metric-cpu strong").classes()).toContain("hot");
  });
});
