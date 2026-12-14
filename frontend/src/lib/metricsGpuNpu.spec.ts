import { describe, expect, it } from "vitest";
import {
  acceleratorSectionsPresent,
  memoryPercent,
  processesUncollected,
  vendorKey,
  type GpuOverviewView,
  type NpuOverviewView,
} from "./metricsGpuNpu";

describe("memoryPercent", () => {
  it("computes a clamped percentage from used and total bytes", () => {
    expect(memoryPercent(2500, 10000)).toBe(25);
    expect(memoryPercent(0, 10000)).toBe(0);
    // 超用与负值都夹紧到 0-100。
    expect(memoryPercent(20000, 10000)).toBe(100);
    expect(memoryPercent(-5, 10000)).toBe(0);
  });

  it("returns null when used or total is missing or total is non-positive", () => {
    expect(memoryPercent(100, 0)).toBeNull();
    expect(memoryPercent(100, null)).toBeNull();
    expect(memoryPercent(100, undefined)).toBeNull();
    expect(memoryPercent(null, 10000)).toBeNull();
    expect(memoryPercent(undefined, 10000)).toBeNull();
  });
});

describe("acceleratorSectionsPresent", () => {
  const gpu: GpuOverviewView = { available: false, gpus: [] };
  const npu: NpuOverviewView = { available: true, cann: null, devices: [] };

  it("hides the whole section for sidecars that report neither key", () => {
    expect(acceleratorSectionsPresent(undefined, undefined)).toBe(false);
  });

  it("shows the section as soon as either key exists, even when unavailable", () => {
    expect(acceleratorSectionsPresent(gpu, undefined)).toBe(true);
    expect(acceleratorSectionsPresent(undefined, npu)).toBe(true);
    expect(acceleratorSectionsPresent(gpu, npu)).toBe(true);
  });
});

describe("vendorKey", () => {
  it("maps domestic vendor codes to i18n keys", () => {
    expect(vendorKey("mthreads")).toBe("metricsGpu.vendorMthreads");
    expect(vendorKey("HYGON")).toBe("metricsGpu.vendorHygon");
    expect(vendorKey("cambricon")).toBe("metricsGpu.vendorCambricon");
    expect(vendorKey("metax")).toBe("metricsGpu.vendorMetax");
    expect(vendorKey("iluvatar")).toBe("metricsGpu.vendorIluvatar");
    expect(vendorKey("biren")).toBe("metricsGpu.vendorBiren");
    expect(vendorKey("enflame")).toBe("metricsGpu.vendorEnflame");
    expect(vendorKey("jingjia")).toBe("metricsGpu.vendorJingjia");
    expect(vendorKey("glenfly")).toBe("metricsGpu.vendorGlenfly");
  });

  it("omits the badge for NVIDIA and unknown or missing vendors", () => {
    expect(vendorKey("nvidia")).toBeNull();
    expect(vendorKey("")).toBeNull();
    expect(vendorKey(undefined)).toBeNull();
    expect(vendorKey("tenstorrent")).toBeNull();
  });
});

describe("process tracking", () => {
  // 国产卡视图模型原样携带 sidecar 的 processesTracked（类型上与 JSON 一一对应）。
  const domesticCard = {
    index: 0,
    uuid: "mthreads:00000000:03:00.0",
    name: "MTT S80",
    vendor: "mthreads",
    driver: null,
    temperature: null,
    utilization: null,
    memUtil: null,
    totalMem: null,
    usedMem: null,
    freeMem: null,
    powerDraw: null,
    powerLimit: null,
    fan: null,
    pstate: null,
    processesTracked: false,
    processes: [],
  };

  it("carries processesTracked through the overview view model", () => {
    const gpu: GpuOverviewView = { available: true, gpus: [domesticCard] };
    expect(gpu.gpus[0].processesTracked).toBe(false);
  });

  it("only treats an explicit false as not collected", () => {
    expect(processesUncollected(domesticCard)).toBe(true);
    expect(processesUncollected({ processesTracked: true })).toBe(false);
    // 旧 sidecar 无该字段：维持「暂无进程」而非「未采集」。
    expect(processesUncollected({})).toBe(false);
    expect(processesUncollected({ processesTracked: undefined })).toBe(false);
  });
});
