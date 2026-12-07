// Docker 资源/引擎 payload 归一化与搜索纯函数测试。
import { describe, expect, it } from "vitest";
import {
  dockerEnginePayload,
  dockerResourcePayload,
  dockerResourceRowKey,
  dockerResourceRowLabel,
  dockerShortId,
  filterDockerResources,
  formatDockerResourceSize,
  type DockerImageRow,
  type DockerNetworkRow,
  type DockerVolumeRow,
} from "./dockerResources";

describe("dockerResourcePayload", () => {
  it("normalizes images and drops malformed rows", () => {
    const payload = dockerResourcePayload(
      {
        available: true,
        needsSudo: false,
        items: [
          {
            id: "sha256:abc123456789",
            repoTags: ["nginx:1.27"],
            repoDigests: ["sha256:def"],
            createdAt: "2026-01-01",
            size: "142MB",
            sizeBytes: 142_000_000,
          },
          { repoTags: ["broken"] },
        ],
      },
      "images",
    );
    expect(payload.available).toBe(true);
    expect(payload.items).toHaveLength(1);
    expect(payload.items[0]).toMatchObject({ id: "sha256:abc123456789", size: "142MB" });
  });

  it("normalizes volumes and networks", () => {
    const volumes = dockerResourcePayload(
      { available: true, items: [{ name: "data", driver: "local", scope: "local", mountpoint: "/x" }] },
      "volumes",
    );
    expect(volumes.items[0]).toMatchObject({ name: "data", mountpoint: "/x" });

    const networks = dockerResourcePayload(
      { available: true, items: [{ id: "0f1e2d3c4b5a", name: "app", driver: "bridge", scope: "local", internal: true }] },
      "networks",
    );
    expect(networks.items[0]).toMatchObject({ name: "app", internal: true });
  });

  it("keeps unavailable/needsSudo verdicts", () => {
    const payload = dockerResourcePayload({ available: false, needsSudo: true }, "images");
    expect(payload).toMatchObject({ available: false, needsSudo: true, items: [] });
  });
});

describe("resource rows", () => {
  const image: DockerImageRow = {
    id: "sha256:1a2b3c4d5e6f7081",
    repoTags: ["nginx:1.27", "nginx:latest"],
    repoDigests: [],
    createdAt: "2026-01-01",
    size: "142MB",
    sizeBytes: 142_000_000,
  };
  const volume: DockerVolumeRow = { name: "data", driver: "local", scope: "local", mountpoint: "/x" };
  const network: DockerNetworkRow = { id: "0f1e2d3c4b5a", name: "app-net", driver: "bridge", scope: "local", internal: false };

  it("uses id for images/networks and name for volumes", () => {
    expect(dockerResourceRowKey("images", image)).toBe(image.id);
    expect(dockerResourceRowKey("volumes", volume)).toBe("data");
    expect(dockerResourceRowKey("networks", network)).toBe(network.id);
    expect(dockerResourceRowLabel("images", image)).toBe("nginx:1.27, nginx:latest");
    expect(dockerResourceRowLabel("volumes", volume)).toBe("data");
    expect(dockerResourceRowLabel("networks", network)).toBe("app-net");
  });

  it("shortens ids and keeps the human size text", () => {
    expect(dockerShortId("sha256:1a2b3c4d5e6f7081")).toBe("1a2b3c4d5e6f");
    expect(dockerShortId("1a2b3c4d5e6f7081")).toBe("1a2b3c4d5e6f");
    expect(formatDockerResourceSize(image)).toBe("142MB");
    expect(formatDockerResourceSize(volume)).toBe("0 B");
  });

  it("filters with whitespace-token AND search", () => {
    const rows = [image, volume, network];
    expect(filterDockerResources("images", [image], "nginx latest")).toEqual([image]);
    expect(filterDockerResources("images", [image], "redis")).toEqual([]);
    expect(filterDockerResources("volumes", [volume], "local /x")).toEqual([volume]);
    expect(filterDockerResources("networks", [network], "app bridge")).toEqual([network]);
    expect(filterDockerResources("images", [image], "")).toEqual([image]);
  });
});

describe("dockerEnginePayload", () => {
  it("normalizes the summary and disk rows", () => {
    const payload = dockerEnginePayload({
      available: true,
      summary: {
        engineVersion: "27.0.1",
        apiVersion: "1.46",
        containers: 4,
        containersRunning: 2,
        images: 9,
        securityOptions: ["seccomp"],
        warnings: [],
      },
      diskUsage: [
        {
          kind: "images",
          total: 9,
          active: 2,
          size: "1GB",
          sizeBytes: 1_000_000_000,
          reclaimable: "200MB",
          reclaimableBytes: 200_000_000,
          reclaimablePercent: 20,
        },
      ],
    });
    expect(payload.available).toBe(true);
    expect(payload.summary).toMatchObject({ engineVersion: "27.0.1", containersRunning: 2 });
    expect(payload.diskUsage).toHaveLength(1);
    expect(payload.diskUsage[0]).toMatchObject({ kind: "images", reclaimablePercent: 20 });
  });

  it("leaves the summary null when the sidecar omits it", () => {
    const payload = dockerEnginePayload({ available: false, needsSudo: true, summary: null, diskUsage: [] });
    expect(payload.summary).toBeNull();
    expect(payload.needsSudo).toBe(true);
  });
});
