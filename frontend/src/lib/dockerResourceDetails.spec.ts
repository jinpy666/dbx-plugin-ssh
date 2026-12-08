// 资源详情 payload 归一化：默认值、坏行丢弃、label 排序。
import { describe, expect, it } from "vitest";
import {
  dockerLabelEntries,
  dockerResourceDetailsPayload,
} from "./dockerResourceDetails";

describe("dockerResourceDetailsPayload", () => {
  it("normalizes an image inspect payload", () => {
    const payload = dockerResourceDetailsPayload(
      {
        resource: "images",
        id: "sha256:1a2b3c4d5e6f",
        details: {
          id: "sha256:1a2b3c4d5e6f",
          repoTags: ["nginx:1.27"],
          repoDigests: [`repo@sha256:${"a".repeat(64)}`],
          createdAt: "2026-11-20T08:15:04Z",
          size: "142MB",
          sizeBytes: 142_000_000,
          architecture: "amd64",
          os: "linux",
          author: "NGINX",
          labels: { maintainer: "nginx" },
        },
        usedBy: [{ id: "a1b2c3d4e5f6", name: "web", state: "running" }],
      },
      "images",
      "sha256:1a2b3c4d5e6f",
    );
    expect(payload.resource).toBe("images");
    expect(payload.details.repoTags).toEqual(["nginx:1.27"]);
    expect(payload.details.sizeBytes).toBe(142_000_000);
    expect(payload.details.labels).toEqual({ maintainer: "nginx" });
    expect(payload.usedBy).toEqual([{ id: "a1b2c3d4e5f6", name: "web", state: "running" }]);
  });

  it("falls back to the requested id and drops malformed usedBy rows", () => {
    const payload = dockerResourceDetailsPayload(
      {
        resource: "volumes",
        details: { name: "pgdata", driver: "local", createdAt: null },
        usedBy: [
          { id: "a1b2c3d4e5f6", name: "db", state: "running" },
          { name: "no-id" },
          null,
          "garbage",
        ],
      },
      "volumes",
      "pgdata",
    );
    expect(payload.id).toBe("pgdata");
    expect(payload.details.name).toBe("pgdata");
    expect(payload.details.createdAt).toBe("");
    expect(payload.details.internal).toBe(false);
    expect(payload.details.ipam).toEqual([]);
    expect(payload.usedBy).toHaveLength(1);
  });

  it("normalizes network IPAM rows and ignores non-string labels", () => {
    const payload = dockerResourceDetailsPayload(
      {
        details: {
          id: "3c4d5e6f7081",
          name: "app-net",
          internal: true,
          attachable: true,
          labels: { project: "dbx", numeric: 7, nested: { a: 1 } },
          ipam: [
            { subnet: "172.18.0.0/16", gateway: "172.18.0.1" },
            { subnet: "", gateway: null },
          ],
        },
      },
      "networks",
      "3c4d5e6f7081",
    );
    expect(payload.details.internal).toBe(true);
    expect(payload.details.attachable).toBe(true);
    expect(payload.details.labels).toEqual({ project: "dbx" });
    expect(payload.details.ipam).toEqual([
      { subnet: "172.18.0.0/16", gateway: "172.18.0.1" },
      { subnet: "", gateway: "" },
    ]);
  });

  it("tolerates a completely missing payload", () => {
    const payload = dockerResourceDetailsPayload(null, "images", "sha256:abcdef123456");
    expect(payload.details.id).toBe("sha256:abcdef123456");
    expect(payload.details.repoTags).toEqual([]);
    expect(payload.usedBy).toEqual([]);
  });
});

describe("dockerLabelEntries", () => {
  it("sorts label rows by key", () => {
    expect(
      dockerLabelEntries({ zebra: "1", alpha: "2", middle: "3" }).map((row) => row.key),
    ).toEqual(["alpha", "middle", "zebra"]);
  });
});
