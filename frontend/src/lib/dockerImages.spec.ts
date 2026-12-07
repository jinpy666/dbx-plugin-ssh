// 镜像历史 payload 归一化与标签目标 UI 校验。
import { describe, expect, it } from "vitest";
import {
  dockerImageHistoryPayload,
  formatImageLayerSize,
  isTagTarget,
  type DockerImageLayer,
} from "./dockerImages";

const layer: DockerImageLayer = {
  id: "sha256:d9e8",
  createdAt: "2026-04-17T07:53:24+08:00",
  createdBy: 'CMD ["/bin/sh"]',
  size: "0B",
  sizeBytes: 0,
  comment: "buildkit.dockerfile.v0",
};

describe("dockerImageHistoryPayload", () => {
  it("normalizes layer rows and drops malformed entries", () => {
    const payload = dockerImageHistoryPayload({
      image: "nginx:1.27",
      layers: [layer, { createdAt: "missing id" }],
    });
    expect(payload.image).toBe("nginx:1.27");
    expect(payload.layers).toHaveLength(1);
    expect(payload.layers[0]).toEqual(layer);
  });

  it("returns an empty list for a missing payload", () => {
    expect(dockerImageHistoryPayload(null)).toEqual({ image: "", layers: [] });
  });
});

describe("image helpers", () => {
  it("prefers the CLI size text and falls back to bytes", () => {
    expect(formatImageLayerSize(layer)).toBe("0B");
    expect(formatImageLayerSize({ ...layer, size: "", sizeBytes: 2048 })).toBe("2.0 KiB");
  });

  it("accepts repository:tag targets and rejects blanks/digests", () => {
    expect(isTagTarget("registry.example.com/team/nginx:1.27")).toBe(true);
    expect(isTagTarget("nginx")).toBe(true);
    expect(isTagTarget("")).toBe(false);
    expect(isTagTarget("nginx:1.27 extra")).toBe(false);
    expect(isTagTarget("nginx@sha256:abc")).toBe(false);
    expect(isTagTarget("-bad")).toBe(false);
  });
});
