// @vitest-environment happy-dom
// 清理数据面：预览调用形状、失败落点、执行携带 confirm/expectedCount 与
// 执行后清零预览 + 记录回收量。
import { describe, expect, it, vi } from "vitest";
import { useDockerPrune } from "./useDockerPrune";

function setup(invoke: ReturnType<typeof vi.fn>) {
  return useDockerPrune({
    params: () => ({ target: "local", cli: "docker" }),
    invoke: invoke as never,
  });
}

describe("useDockerPrune", () => {
  it("loads a preview with the shared params and normalizes the payload", async () => {
    const invoke = vi.fn().mockResolvedValue({
      available: true,
      needsSudo: false,
      target: "volumes",
      count: 1,
      items: [{ id: "dbx-orphan", label: "dbx-orphan", detail: "local" }],
      reclaimable: "220MB",
      reclaimableBytes: 220_000_000,
    });
    const prune = setup(invoke);
    await prune.load("volumes");
    expect(invoke).toHaveBeenCalledWith(
      "docker/prune/preview",
      { target: "local", cli: "docker", pruneTarget: "volumes" },
      { timeoutMs: 45_000 },
    );
    expect(prune.preview.value?.count).toBe(1);
    expect(prune.preview.value?.reclaimable).toBe("220MB");
    expect(prune.loading.value).toBe(false);
    expect(prune.error.value).toBe("");
  });

  it("surfaces preview failures without losing the target", async () => {
    const invoke = vi.fn().mockRejectedValue(new Error("daemon unreachable"));
    const prune = setup(invoke);
    await prune.load("images");
    expect(prune.error.value).toBe("daemon unreachable");
    expect(prune.preview.value?.target).toBe("images");
    expect(prune.loading.value).toBe(false);
  });

  it("applies with confirm and the previewed count, then resets the list", async () => {
    const invoke = vi
      .fn()
      .mockResolvedValueOnce({
        available: true,
        needsSudo: false,
        target: "containers",
        count: 2,
        items: [
          { id: "3f2a1b4c5d6e", label: "web", detail: "" },
          { id: "9a8b7c6d5e4f", label: "batch", detail: "" },
        ],
        reclaimable: "3.1MB",
        reclaimableBytes: 3_100_000,
      })
      .mockResolvedValueOnce({ success: true, target: "containers", reclaimed: "3.1MB" });
    const prune = setup(invoke);
    await prune.load("containers");
    const ok = await prune.apply();
    expect(ok).toBe(true);
    expect(invoke).toHaveBeenLastCalledWith(
      "docker/prune/apply",
      { target: "local", cli: "docker", pruneTarget: "containers", confirm: true, expectedCount: 2 },
      { timeoutMs: 150_000 },
    );
    expect(prune.reclaimed.value).toBe("3.1MB");
    expect(prune.preview.value?.count).toBe(0);
    expect(prune.preview.value?.items).toEqual([]);
  });

  it("does nothing when no preview was loaded", async () => {
    const invoke = vi.fn();
    const prune = setup(invoke);
    expect(await prune.apply()).toBe(false);
    expect(invoke).not.toHaveBeenCalled();
  });

  it("keeps the preview when the cleanup fails", async () => {
    const invoke = vi
      .fn()
      .mockResolvedValueOnce({
        available: true,
        needsSudo: false,
        target: "images",
        count: 1,
        items: [{ id: "sha256:0f1e", label: "<none>", detail: "1GB" }],
        reclaimable: "1GB",
        reclaimableBytes: 1_000_000_000,
      })
      .mockRejectedValueOnce(new Error("Refusing to prune: drifted"));
    const prune = setup(invoke);
    await prune.load("images");
    expect(await prune.apply()).toBe(false);
    expect(prune.error.value).toContain("Refusing to prune");
    expect(prune.preview.value?.count).toBe(1);
    expect(prune.applying.value).toBe(false);
  });

  it("resets preview, error and reclaimed state", async () => {
    const invoke = vi.fn().mockResolvedValue({ available: false, target: "networks" });
    const prune = setup(invoke);
    await prune.load("networks");
    prune.reset();
    expect(prune.preview.value).toBeNull();
    expect(prune.error.value).toBe("");
    expect(prune.reclaimed.value).toBe("");
  });
});
