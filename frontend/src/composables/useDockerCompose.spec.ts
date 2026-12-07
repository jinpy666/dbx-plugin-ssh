// @vitest-environment happy-dom
// Compose 数据面：清单加载与受控动作（confirm + 执行后重载）。
import { describe, expect, it, vi } from "vitest";
import { useDockerCompose } from "./useDockerCompose";

function setup(invoke: ReturnType<typeof vi.fn>) {
  return useDockerCompose({
    params: () => ({ target: "local" }),
    invoke: invoke as never,
  });
}

const listing = {
  available: true,
  needsSudo: false,
  composeVersion: "2.29.7",
  projects: [
    { name: "dbx", status: "running(2)", state: "running", running: 2, total: 2, configFiles: ["/a.yml"] },
  ],
};

describe("useDockerCompose", () => {
  it("loads the project list on creation", async () => {
    const invoke = vi.fn(async () => listing);
    const api = setup(invoke);
    await Promise.resolve();
    await Promise.resolve();
    expect(invoke).toHaveBeenCalledWith(
      "docker/compose/list",
      { target: "local" },
      { timeoutMs: 45_000 },
    );
    expect(api.payload.value.projects[0].name).toBe("dbx");
  });

  it("runs a confirmed action and reloads the list", async () => {
    const invoke = vi.fn(async (method: string) =>
      method === "docker/compose/action" ? { success: true } : listing,
    );
    const api = setup(invoke);
    expect(await api.action("dbx", "down")).toBe(true);
    expect(invoke).toHaveBeenCalledWith(
      "docker/compose/action",
      { target: "local", project: "dbx", action: "down", confirm: true },
      { timeoutMs: 320_000 },
    );
    expect(invoke.mock.calls.filter(([method]) => method === "docker/compose/list").length).toBe(2);
  });

  it("routes up through docker/compose/up with the compose file", async () => {
    const invoke = vi.fn(async (method: string) =>
      method === "docker/compose/up" ? { success: true } : listing,
    );
    const api = setup(invoke);
    expect(await api.action("dbx", "up", { configFile: "/srv/dbx/docker-compose.yml" })).toBe(true);
    expect(invoke).toHaveBeenCalledWith(
      "docker/compose/up",
      {
        target: "local",
        project: "dbx",
        action: "up",
        confirm: true,
        configFile: "/srv/dbx/docker-compose.yml",
        build: false,
      },
      { timeoutMs: 320_000 },
    );
  });

  it("surfaces action failures without dropping the list", async () => {
    const invoke = vi.fn(async (method: string) => {
      if (method === "docker/compose/action") {
        throw new Error("Unsupported compose action 'scale'");
      }
      return listing;
    });
    const api = setup(invoke);
    await Promise.resolve();
    expect(await api.action("dbx", "down")).toBe(false);
    expect(api.error.value).toContain("Unsupported compose action");
    expect(api.payload.value.projects).toHaveLength(1);
  });
});
