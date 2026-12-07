// Compose 清单 payload 归一化与状态文案测试。
import { describe, expect, it } from "vitest";
import {
  dockerComposePayload,
  dockerComposeStatusLabel,
  emptyDockerComposePayload,
} from "./dockerCompose";

describe("dockerComposePayload", () => {
  it("normalizes projects and drops nameless rows", () => {
    const payload = dockerComposePayload({
      available: true,
      needsSudo: false,
      composeVersion: "2.29.7",
      projects: [
        {
          name: "dbx",
          status: "running(2)",
          state: "RUNNING",
          running: 2,
          total: 2,
          configFiles: ["/srv/dbx/docker-compose.yml", 42],
        },
        { status: "running(1)" },
        "broken",
      ],
    });
    expect(payload.composeVersion).toBe("2.29.7");
    expect(payload.projects).toHaveLength(1);
    expect(payload.projects[0]).toMatchObject({
      name: "dbx",
      state: "running",
      running: 2,
      total: 2,
      configFiles: ["/srv/dbx/docker-compose.yml"],
    });
  });

  it("keeps the unavailable shape", () => {
    const payload = dockerComposePayload({ available: false, needsSudo: true });
    expect(payload.available).toBe(false);
    expect(payload.needsSudo).toBe(true);
    expect(payload.projects).toEqual([]);
  });

  it("degrades unknown payloads to an empty list", () => {
    expect(dockerComposePayload(null)).toEqual(emptyDockerComposePayload());
    expect(dockerComposePayload([])).toEqual(emptyDockerComposePayload());
  });
});

describe("dockerComposeStatusLabel", () => {
  it("prefers the running/total ratio", () => {
    expect(
      dockerComposeStatusLabel({
        name: "dbx",
        status: "running(2)",
        state: "running",
        running: 2,
        total: 2,
        configFiles: [],
      }),
    ).toBe("2/2");
  });

  it("falls back to the raw status when no counts exist", () => {
    expect(
      dockerComposeStatusLabel({
        name: "dbx",
        status: "unknown",
        state: "unknown",
        running: 0,
        total: 0,
        configFiles: [],
      }),
    ).toBe("unknown");
  });
});
