// @vitest-environment happy-dom
// 镜像数据面：拉取/标签/历史调用形状与错误落点。
import { describe, expect, it, vi } from "vitest";
import { useDockerImages } from "./useDockerImages";

function setup(invoke: ReturnType<typeof vi.fn>) {
  return useDockerImages({
    params: () => ({ target: "local" }),
    invoke: invoke as never,
  });
}

describe("useDockerImages", () => {
  it("pulls with the image reference and clears busy", async () => {
    const invoke = vi.fn(async () => ({ image: "nginx:latest", output: "" }));
    const api = setup(invoke);
    const ok = await api.pull("nginx:latest");
    expect(ok).toBe(true);
    expect(invoke).toHaveBeenCalledWith(
      "docker/images/pull",
      { target: "local", image: "nginx:latest" },
      { timeoutMs: 620_000 },
    );
    expect(api.busy.value).toBe(false);
    expect(api.error.value).toBe("");
  });

  it("tags by image id and target reference", async () => {
    const invoke = vi.fn(async () => ({ success: true }));
    const api = setup(invoke);
    expect(await api.tag("sha256:0123456789ab", "team/nginx:1.27")).toBe(true);
    expect(invoke).toHaveBeenCalledWith(
      "docker/images/tag",
      { target: "local", image: "sha256:0123456789ab", targetReference: "team/nginx:1.27" },
      { timeoutMs: 45_000 },
    );
  });

  it("pushes with the repository reference and the long timeout", async () => {
    const invoke = vi.fn(async () => ({ success: true, image: "team/nginx:1.27" }));
    const api = setup(invoke);
    expect(await api.push("team/nginx:1.27")).toBe(true);
    expect(invoke).toHaveBeenCalledWith(
      "docker/images/push",
      { target: "local", image: "team/nginx:1.27" },
      { timeoutMs: 920_000 },
    );
  });

  it("exports to an absolute tar path and surfaces failures", async () => {
    const invoke = vi.fn(async () => ({ success: true, image: "nginx:1.27", path: "/tmp/a.tar" }));
    const api = setup(invoke);
    expect(await api.exportImage("nginx:1.27", "/tmp/a.tar")).toBe(true);
    expect(invoke).toHaveBeenCalledWith(
      "docker/images/export",
      { target: "local", image: "nginx:1.27", path: "/tmp/a.tar" },
      { timeoutMs: 620_000 },
    );

    const failing = setup(vi.fn(async () => Promise.reject(new Error("Invalid export path"))));
    expect(await failing.exportImage("nginx:1.27", "rel.tar")).toBe(false);
    expect(failing.error.value).toContain("Invalid export path");
    expect(failing.busy.value).toBe(false);
  });

  it("loads and normalizes history layers", async () => {
    const invoke = vi.fn(async () => ({
      image: "nginx:latest",
      layers: [
        {
          id: "sha256:d9e8",
          createdAt: "2026-01-01",
          createdBy: "CMD",
          size: "1MB",
          sizeBytes: 1_000_000,
          comment: "buildkit",
        },
      ],
    }));
    const api = setup(invoke);
    expect(await api.loadHistory("nginx:latest")).toBe(true);
    expect(api.layers.value).toHaveLength(1);
    expect(api.layers.value[0]?.comment).toBe("buildkit");
  });

  it("keeps failures in the image error and returns false", async () => {
    const invoke = vi.fn(async () => {
      throw new Error("pull access denied");
    });
    const api = setup(invoke);
    expect(await api.pull("private/image:latest")).toBe(false);
    expect(api.error.value).toContain("pull access denied");
    expect(api.busy.value).toBe(false);
  });
});
