// Docker 清理 payload 归一化与目标元数据纯函数测试。
import { describe, expect, it } from "vitest";
import {
  DOCKER_PRUNE_TARGETS,
  dockerPrunePreviewPayload,
  dockerPruneResultPayload,
  dockerPruneTargetLabelKey,
  emptyDockerPrunePreview,
  isDockerPruneTarget,
} from "./dockerPrune";

describe("dockerPrunePreviewPayload", () => {
  it("keeps the sidecar shape and drops malformed item rows", () => {
    const preview = dockerPrunePreviewPayload(
      {
        available: true,
        needsSudo: false,
        target: "volumes",
        count: 2,
        items: [
          { id: "dbx-orphan", label: "dbx-orphan", detail: "local" },
          { id: "", label: "broken" },
          "nope",
        ],
        reclaimable: "220MB",
        reclaimableBytes: 220_000_000,
      },
      "images",
    );
    expect(preview.target).toBe("volumes");
    expect(preview.count).toBe(2);
    expect(preview.items).toEqual([
      { id: "dbx-orphan", label: "dbx-orphan", detail: "local" },
    ]);
    expect(preview.reclaimable).toBe("220MB");
    expect(preview.reclaimableBytes).toBe(220_000_000);
  });

  it("forces zero count when the engine is unavailable", () => {
    const preview = dockerPrunePreviewPayload(
      { available: false, needsSudo: true, target: "containers", count: 3, items: [{ id: "a" }] },
      "containers",
    );
    expect(preview.available).toBe(false);
    expect(preview.needsSudo).toBe(true);
    expect(preview.count).toBe(0);
    expect(preview.items).toHaveLength(1);
  });

  it("falls back to the requested target for unknown payloads", () => {
    const preview = dockerPrunePreviewPayload(null, "buildCache");
    expect(preview.target).toBe("buildCache");
    expect(preview.available).toBe(false);
    expect(preview.reclaimable).toBe("0B");
  });
});

describe("prune target metadata", () => {
  it("maps every target to a distinct i18n label key", () => {
    const keys = DOCKER_PRUNE_TARGETS.map((target) => dockerPruneTargetLabelKey(target));
    expect(new Set(keys).size).toBe(DOCKER_PRUNE_TARGETS.length);
    for (const key of keys) expect(key.startsWith("docker.pruneTarget")).toBe(true);
  });

  it("recognizes only supported targets", () => {
    expect(isDockerPruneTarget("buildCache")).toBe(true);
    expect(isDockerPruneTarget("build-cache")).toBe(false);
    expect(isDockerPruneTarget("everything")).toBe(false);
  });

  it("builds an empty preview for a target", () => {
    const preview = emptyDockerPrunePreview("networks");
    expect(preview).toMatchObject({ target: "networks", count: 0, items: [], reclaimable: "0B" });
  });
});

describe("dockerPruneResultPayload", () => {
  it("reads the reclaimed size from the apply payload", () => {
    expect(
      dockerPruneResultPayload({ success: true, target: "images", reclaimed: "1.25GB" }),
    ).toEqual({ success: true, target: "images", reclaimed: "1.25GB" });
  });

  it("degrades unknown payloads to a failed containers result", () => {
    expect(dockerPruneResultPayload(undefined)).toEqual({
      success: false,
      target: "containers",
      reclaimed: "",
    });
  });
});
