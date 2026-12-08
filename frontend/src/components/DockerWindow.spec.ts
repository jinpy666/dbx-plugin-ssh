// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { flushPromises, mount } from "@vue/test-utils";
import DockerWindow from "./DockerWindow.vue";
import { DOCKER_ENGINE_STORE_KEY, saveDockerEngineSettings } from "../lib/dockerEngine";
import { pluginStore } from "../lib/pluginStore";

// Docker 独立浮窗：列表 + 详情分栏、首轮自动打开日志、行点击/行菜单换页签、
// 分栏拖拽/键盘、详情收起与目标切换重载。日志/文件/终端页签以 stub 替换
// （它们的生命周期由各自 composable 覆盖），这里锁浮窗编排与呈现契约。

const t = (key: string, values?: Record<string, string | number>) =>
  values ? `${key}|${JSON.stringify(values)}` : key;

function row(overrides: Record<string, string> = {}) {
  return {
    id: "3f2a1b4c5d6e",
    name: "web-1",
    image: "nginx:1.27",
    state: "running",
    status: "Up 2 hours",
    ports: "0.0.0.0:8080->80/tcp",
    createdAt: "2026-11-20",
    ...overrides,
  };
}

const RUNNING = row();
const STOPPED = row({ id: "9c8b7a6f5e4d", name: "db-1", image: "postgres:16", state: "exited", status: "Exited (0) 1h ago", ports: "" });
const OTHER = row({ id: "112233aabbcc", name: "cache", image: "redis:7", state: "paused", status: "Paused", ports: "6379/tcp" });

const stubs = {
  DockerLogsPane: {
    name: "DockerLogsPane",
    props: ["active", "target", "text", "tail"],
    template: `<div class="logs-stub" :data-active="String(active)" :data-target="target.id" :data-tail="tail">{{ text }}</div>`,
  },
  DockerFilesPane: {
    name: "DockerFilesPane",
    props: ["target"],
    template: `<div class="files-stub" :data-target="target.id" />`,
  },
  DockerTerminalPane: {
    name: "DockerTerminalPane",
    props: ["target", "active"],
    template: `<div class="terminal-stub" :data-target="target.id" :data-active="String(active)" />`,
  },
  DockerMonitorPane: {
    name: "DockerMonitorPane",
    props: ["snapshot", "history"],
    template: `<div class="stats-stub" :data-count="snapshot.stats.length" :data-history="history.length" />`,
  },
};

interface MountOptions {
  containers?: Array<ReturnType<typeof row>>;
  available?: boolean;
  needsSudo?: boolean;
  targetMode?: "ssh" | "local";
  stats?: Array<Record<string, unknown>>;
}

function mountWindow(options: MountOptions = {}) {
  const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
  const lists: Record<string, Array<ReturnType<typeof row>>> = {
    "s1": options.containers ?? [STOPPED, RUNNING],
    "s2": [OTHER],
  };
  vi.stubGlobal("dbxPlugin", {
    invoke: async (method: string, params: Record<string, unknown> = {}) => {
      calls.push({ method, params });
      if (method === "docker/list") {
        const available = options.available ?? true;
        return {
          available,
          needsSudo: options.needsSudo ?? false,
          containers: available ? lists[String(params.sessionId ?? "s1")] ?? [] : [],
        };
      }
      if (method === "docker/logs") return { logs: "hello-log", container: { id: "x", name: "web-1", image: "nginx", status: "Up", running: true, startedAt: "", health: null, restartPolicy: "no" } };
      if (method === "docker/stats") {
        const stats = options.stats ?? [];
        return { available: stats.length > 0, needsSudo: false, sampledAt: 1, stats };
      }
      if (method === "docker/action") return { success: true, output: "" };
      if (method === "docker/create") return { id: "5f4e3d2c1b0a", name: "new", started: true, output: "" };
      if (method === "docker/rename") return { success: true, id: "x", name: String(params.name || "") };
      if (method === "docker/clone") return { id: "x", name: String(params.name || ""), sourceId: String(params.containerId || ""), image: "x", started: false };
      if (method === "docker/resources/list") {
        const resource = String(params.resource ?? "");
        return {
          available: true,
          needsSudo: false,
          resource,
          items:
            resource === "images"
              ? [{
                  id: "sha256:1a2b3c4d5e6f7081",
                  repoTags: ["nginx:1.27"],
                  repoDigests: [],
                  createdAt: "2026-01-01",
                  size: "142MB",
                  sizeBytes: 142_000_000,
                }]
              : [],
        };
      }
      if (method === "docker/engine/info") {
        return {
          available: true,
          needsSudo: false,
          summary: { engineVersion: "27.0.1", apiVersion: "1.46" },
          diskUsage: [],
        };
      }
      throw new Error(`Unexpected host call: ${method}`);
    },
    onEvent: () => () => undefined,
    onBinary: () => () => undefined,
  });
  const wrapper = mount(DockerWindow, {
    attachTo: document.body,
    props: { t, sessionId: "s1", connectionId: "conn-1", targetMode: options.targetMode ?? "ssh" },
    global: { stubs },
  });
  return { wrapper, calls };
}

const detailName = (wrapper: ReturnType<typeof mountWindow>["wrapper"]) =>
  wrapper.find(".docker-detail-name").text();
const activeTab = (wrapper: ReturnType<typeof mountWindow>["wrapper"]) =>
  wrapper.find(".docker-detail-tab.is-active").attributes("data-test");

beforeEach(() => {
  pluginStore.removeItem(DOCKER_ENGINE_STORE_KEY);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  pluginStore.removeItem(DOCKER_ENGINE_STORE_KEY);
  document.body.innerHTML = "";
});

describe("DockerWindow layout", () => {
  it("auto-opens the first running container on the logs tab", async () => {
    const { wrapper, calls } = mountWindow();
    await flushPromises();

    // 列表第一行是 exited，自动打开应优先 running。
    expect(detailName(wrapper)).toBe("web-1");
    expect(activeTab(wrapper)).toBe("docker-detail-tab-logs");
    expect(wrapper.find(".logs-stub").attributes("data-active")).toBe("true");
    expect(wrapper.find(".docker-row--selected").text()).toContain("web-1");
    const logs = calls.find((call) => call.method === "docker/logs")!;
    expect(logs.params).toMatchObject({ containerId: RUNNING.id, sessionId: "s1", tail: 200 });
    expect(wrapper.find(".logs-stub").text()).toBe("hello-log");
    wrapper.unmount();
  });

  it("switches containers without leaving the current tab", async () => {
    const { wrapper } = mountWindow();
    await flushPromises();
    await wrapper.find("[data-test='docker-detail-tab-files']").trigger("click");
    await flushPromises();

    await wrapper.findAll(".docker-row")[0]!.trigger("click");
    await flushPromises();
    expect(detailName(wrapper)).toBe("db-1");
    expect(activeTab(wrapper)).toBe("docker-detail-tab-files");
    expect(wrapper.find(".files-stub").attributes("data-target")).toBe(STOPPED.id);
    wrapper.unmount();
  });

  it("opens a tab directly from the row menu", async () => {
    const { wrapper } = mountWindow();
    await flushPromises();
    await wrapper.findAll(".docker-row-trigger")[0]!.trigger("click");
    await flushPromises();
    const items = [...document.body.querySelectorAll<HTMLButtonElement>(".docker-row-menu-item")];
    items.find((item) => item.textContent?.includes("docker.actionFiles"))!.click();
    await flushPromises();
    expect(detailName(wrapper)).toBe("db-1");
    expect(activeTab(wrapper)).toBe("docker-detail-tab-files");
    expect(wrapper.find(".files-stub").attributes("data-target")).toBe(STOPPED.id);
    wrapper.unmount();
  });

  it("collapses the detail and leaves the list full width", async () => {
    const { wrapper } = mountWindow();
    await flushPromises();
    await wrapper.find("[data-test='docker-detail-close']").trigger("click");
    await flushPromises();
    expect(wrapper.find(".docker-detail").exists()).toBe(false);
    expect((wrapper.find(".docker-list-pane").element as HTMLElement).style.flexBasis).toBe("100%");
    wrapper.unmount();
  });

  it("emits close from the window header", async () => {
    const { wrapper } = mountWindow();
    await flushPromises();
    await wrapper.find("[data-test='docker-float-close']").trigger("click");
    expect(wrapper.emitted("close")).toEqual([[]]);
    wrapper.unmount();
  });

  it("opens the create dialog from the header and the rename dialog from a row", async () => {
    const { wrapper } = mountWindow();
    await flushPromises();
    await wrapper.find("[data-test='docker-create-open']").trigger("click");
    await flushPromises();
    expect(document.body.querySelector("[data-test='docker-create-name']")).not.toBeNull();

    await wrapper.findAll(".docker-row-trigger")[0]!.trigger("click");
    await flushPromises();
    const rename = [...document.body.querySelectorAll<HTMLButtonElement>(".docker-row-menu-item")]
      .find((item) => item.textContent?.includes("docker.actionRename"));
    expect(rename).toBeDefined();
    rename!.click();
    await flushPromises();
    expect(document.body.querySelector("[data-test='docker-rename-input']")).not.toBeNull();
    wrapper.unmount();
  });

  it("opens the clone dialog from a row with the -copy prefill", async () => {
    const { wrapper } = mountWindow();
    await flushPromises();
    await wrapper.findAll(".docker-row-trigger")[0]!.trigger("click");
    await flushPromises();
    const clone = [...document.body.querySelectorAll<HTMLButtonElement>(".docker-row-menu-item")]
      .find((item) => item.textContent?.includes("docker.actionClone"));
    expect(clone).toBeDefined();
    clone!.click();
    await flushPromises();
    const input = document.body.querySelector<HTMLInputElement>("[data-test='docker-clone-input']");
    expect(input).not.toBeNull();
    expect(input!.value).toBe("db-1-copy");
    wrapper.unmount();
  });

  it("switches between container, resource and engine views", async () => {
    const { wrapper, calls } = mountWindow();
    await flushPromises();

    await wrapper.find("[data-test='docker-view-images']").trigger("click");
    await flushPromises();
    expect(wrapper.find("[data-test='docker-images-table']").exists()).toBe(true);
    expect(calls.some((call) => call.method === "docker/resources/list" && call.params.resource === "images")).toBe(true);

    await wrapper.find("[data-test='docker-view-engine']").trigger("click");
    await flushPromises();
    expect(wrapper.text()).toContain("docker.engineTitle");
    expect(calls.some((call) => call.method === "docker/engine/info")).toBe(true);

    await wrapper.find("[data-test='docker-view-containers']").trigger("click");
    await flushPromises();
    expect(detailName(wrapper)).toBe("web-1");
    wrapper.unmount();
  });

  it("matches stats rows by the short container id", async () => {
    const { wrapper } = mountWindow({
      stats: [{
        containerId: RUNNING.id.slice(0, 12),
        name: "web-1",
        cpuPercent: 1.5,
        memBytes: 1024,
        memLimitBytes: 2048,
        memPercent: 50,
        netRxBytes: 0,
        netTxBytes: 0,
        blockReadBytes: 0,
        blockWriteBytes: 0,
        pids: 3,
      }],
    });
    await flushPromises();
    await wrapper.find("[data-test='docker-detail-tab-monitor']").trigger("click");
    await flushPromises();
    expect(wrapper.find(".stats-stub").attributes("data-count")).toBe("1");
    wrapper.unmount();
  });

  it("renders the unavailable state without a split", async () => {
    const { wrapper } = mountWindow({ available: false });
    await flushPromises();
    expect(wrapper.find(".docker-unavailable").text()).toContain("docker.unavailableTitle");
    expect(wrapper.find(".docker-float-body").exists()).toBe(false);
    wrapper.unmount();
  });
});

describe("DockerWindow split and target", () => {
  it("resizes the list pane with arrow keys and clamps to 25%", async () => {
    const { wrapper } = mountWindow();
    await flushPromises();
    const divider = wrapper.find("[data-test='docker-divider']");
    const pane = wrapper.find(".docker-list-pane").element as HTMLElement;
    expect(pane.style.flexBasis).toBe("32%");

    await divider.trigger("keydown", { key: "ArrowLeft" });
    expect(pane.style.flexBasis).toBe("30%");

    for (let i = 0; i < 6; i += 1) await divider.trigger("keydown", { key: "ArrowLeft" });
    expect(pane.style.flexBasis).toBe("25%");
    expect(divider.attributes("aria-valuenow")).toBe("25");
    wrapper.unmount();
  });

  it("reloads the list and auto-opens the new target", async () => {
    const { wrapper, calls } = mountWindow();
    await flushPromises();
    expect(detailName(wrapper)).toBe("web-1");

    await wrapper.setProps({ sessionId: "s2" });
    await flushPromises();
    expect(detailName(wrapper)).toBe("cache");
    expect(calls.filter((call) => call.method === "docker/list").at(-1)!.params).toMatchObject({ sessionId: "s2" });
    wrapper.unmount();
  });
});

describe("DockerWindow sudo mode", () => {
  const sudoSwitch = (wrapper: ReturnType<typeof mountWindow>["wrapper"]) =>
    wrapper.find(".docker-sudo-label [data-slot='switch']");

  it("toggles sudo mode for SSH targets and refreshes with sudo/needsSudo", async () => {
    const { wrapper, calls } = mountWindow();
    await flushPromises();
    const before = sudoSwitch(wrapper);
    expect(before.exists()).toBe(true);
    expect(before.attributes("disabled")).toBeUndefined();
    expect(before.attributes("aria-checked")).toBe("false");

    await before.trigger("click");
    await flushPromises();
    expect(sudoSwitch(wrapper).attributes("aria-checked")).toBe("true");
    expect(calls.filter((call) => call.method === "docker/list").at(-1)!.params).toMatchObject({
      sessionId: "s1",
      sudo: true,
      needsSudo: true,
    });
    wrapper.unmount();
  });

  it("disables the sudo switch for local targets", async () => {
    const { wrapper } = mountWindow({ targetMode: "local" });
    await flushPromises();
    const control = sudoSwitch(wrapper);
    expect(control.attributes("disabled")).toBeDefined();
    expect(control.attributes("title")).toBeUndefined();
    expect(wrapper.find(".docker-sudo-label").attributes("title")).toBe("docker.sudoModeLocal");

    await control.trigger("click");
    await flushPromises();
    expect(sudoSwitch(wrapper).attributes("aria-checked")).toBe("false");
    wrapper.unmount();
  });

  it("prefers the sudo-mode failure hint when elevation still cannot reach the daemon", async () => {
    saveDockerEngineSettings("conn-1", { cli: "", socket: "", host: "", sudo: true });
    const { wrapper } = mountWindow({ available: false, needsSudo: true });
    await flushPromises();
    const hint = wrapper.find(".docker-empty-hint");
    expect(hint.text()).toContain("docker.sudoModeFailed");
    expect(hint.text()).not.toContain("docker.unavailableSudo");
    wrapper.unmount();
  });
});
