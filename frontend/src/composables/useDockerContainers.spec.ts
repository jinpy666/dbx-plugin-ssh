// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { flushPromises, mount } from "@vue/test-utils";
import { defineComponent, h } from "vue";
import { useDockerContainers } from "./useDockerContainers";
import {
  DOCKER_ENGINE_STORE_KEY,
  loadDockerEngineSettings,
  saveDockerEngineSettings,
} from "../lib/dockerEngine";
import { pluginStore } from "../lib/pluginStore";

// Docker 数据面：绑定会话优先、列表归一与失败退避、动作确认门、引擎设置
// 落盘、stats 只采样 running 行、目标切换重探。视图层（DockerWindow）另测。

type Api = ReturnType<typeof useDockerContainers>;

const Harness = defineComponent({
  props: {
    sessionId: { type: String, default: "s1" },
    connectionId: { type: String, default: "conn-1" },
    targetMode: { type: String, default: "ssh" },
  },
  setup(props) {
    const api = useDockerContainers({
      sessionId: () => props.sessionId,
      connectionId: () => props.connectionId,
      targetMode: () => props.targetMode as "ssh" | "local",
    });
    return { api };
  },
  render: () => h("div"),
});

function container(id: string, state = "running") {
  return { id, name: id, image: "nginx", state, status: "Up", ports: "", createdAt: "" };
}

function installHost(options: {
  list?: () => unknown;
  action?: (params: Record<string, unknown>) => unknown;
} = {}) {
  const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
  vi.stubGlobal("dbxPlugin", {
    invoke: async (method: string, params: Record<string, unknown> = {}) => {
      calls.push({ method, params });
      if (method === "docker/list") {
        if (options.list) return options.list();
        const running = [container("c1"), container("c2", "exited")];
        return { available: true, needsSudo: false, containers: running };
      }
      if (method === "docker/stats") return { available: false, needsSudo: false, sampledAt: 0, stats: [] };
      if (method === "docker/action") {
        if (options.action) return options.action(params);
        return { success: true, output: "" };
      }
      throw new Error(`Unexpected host call: ${method}`);
    },
    onEvent: () => () => undefined,
    onBinary: () => () => undefined,
  });
  return calls;
}

async function mountHarness(props: Record<string, unknown> = {}) {
  const wrapper = mount(Harness, { props, attachTo: document.body });
  await flushPromises();
  return { wrapper, api: (wrapper.vm as unknown as { api: Api }).api };
}

const listParams = (calls: Array<{ method: string; params: Record<string, unknown> }>) =>
  calls.filter((call) => call.method === "docker/list").map((call) => call.params);

beforeEach(() => {
  pluginStore.removeItem(DOCKER_ENGINE_STORE_KEY);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  pluginStore.removeItem(DOCKER_ENGINE_STORE_KEY);
  document.body.innerHTML = "";
});

describe("useDockerContainers", () => {
  it("loads the list bound to the workbench session", async () => {
    const calls = installHost();
    const { wrapper, api } = await mountHarness();
    expect(api.mode.value).toBe("ssh");
    expect(api.containers.value.map((row) => row.id)).toEqual(["c1", "c2"]);
    expect(api.available.value).toBe(true);
    expect(listParams(calls)[0]!).toMatchObject({ sessionId: "s1" });
    expect(listParams(calls)[0]!).not.toHaveProperty("target");
    wrapper.unmount();
  });

  it("uses target:local and no session for the local workbench", async () => {
    const calls = installHost();
    const { wrapper, api } = await mountHarness({ targetMode: "local" });
    expect(api.mode.value).toBe("local");
    expect(listParams(calls)[0]!).toMatchObject({ target: "local" });
    expect(listParams(calls)[0]!).not.toHaveProperty("sessionId");
    wrapper.unmount();
  });

  it("pauses polling after three consecutive failures and recovers on retry", async () => {
    const calls = installHost({ list: () => { throw new Error("daemon down"); } });
    const { wrapper, api } = await mountHarness();
    expect(api.pollPaused.value).toBe(false);
    await api.refresh();
    await api.refresh();
    expect(api.pollPaused.value).toBe(true);
    expect(api.listError.value).toBe("daemon down");

    calls.length = 0;
    installHost();
    await api.retryPolling();
    expect(api.pollPaused.value).toBe(false);
    expect(api.listError.value).toBe("");
    expect(api.containers.value).toHaveLength(2);
    wrapper.unmount();
  });

  it("dispatches direct actions and gates kill/rm behind confirmation", async () => {
    const calls = installHost();
    const { wrapper, api } = await mountHarness();
    const target = api.containers.value[0]!;

    api.requestAction(target, "restart");
    await flushPromises();
    expect(api.busyContainerId.value).toBe("");
    const actions = calls.filter((call) => call.method === "docker/action");
    expect(actions.map((call) => call.params.action)).toEqual(["restart"]);

    api.requestAction(target, "kill");
    expect(api.confirmTarget.value).toMatchObject({ id: "c1", action: "kill" });
    expect(calls.filter((call) => call.method === "docker/action")).toHaveLength(1);

    await api.confirmAction(false);
    expect(calls.filter((call) => call.method === "docker/action")).toHaveLength(1);

    api.requestAction(target, "kill");
    await api.confirmAction(true);
    expect(calls.filter((call) => call.method === "docker/action").at(-1)!.params).toMatchObject({ containerId: "c1", action: "kill" });
    expect(api.confirmTarget.value).toBeNull();
    wrapper.unmount();
  });

  it("persists engine settings and re-reads the list with them", async () => {
    const calls = installHost();
    const { wrapper, api } = await mountHarness();
    calls.length = 0;
    api.applyEngineSettings({ cli: "podman", socket: "", host: "", sudo: false });
    await flushPromises();
    expect(loadDockerEngineSettings("conn-1")).toEqual({ cli: "podman", socket: "", host: "", sudo: false });
    expect(listParams(calls).at(-1)!).toMatchObject({ cli: "podman" });
    wrapper.unmount();
  });

  it("toggles sudo mode, persists it, and re-reads with sudo/needsSudo", async () => {
    const calls = installHost();
    const { wrapper, api } = await mountHarness();
    calls.length = 0;
    api.setSudoMode(true);
    await flushPromises();
    expect(api.engineSettings.value.sudo).toBe(true);
    expect(loadDockerEngineSettings("conn-1").sudo).toBe(true);
    expect(listParams(calls).at(-1)!).toMatchObject({ sessionId: "s1", sudo: true, needsSudo: true });

    calls.length = 0;
    api.setSudoMode(false);
    await flushPromises();
    expect(loadDockerEngineSettings("conn-1").sudo).toBe(false);
    expect(listParams(calls).at(-1)!).not.toHaveProperty("sudo");
    expect(listParams(calls).at(-1)!).not.toHaveProperty("needsSudo");
    wrapper.unmount();
  });

  it("keeps cli/socket/host when toggling sudo and the settings popover keeps sudo", async () => {
    const calls = installHost();
    const { wrapper, api } = await mountHarness();
    api.applyEngineSettings({ cli: "podman", socket: "/run/podman.sock", host: "", sudo: false });
    await flushPromises();
    api.setSudoMode(true);
    await flushPromises();
    expect(loadDockerEngineSettings("conn-1")).toEqual({
      cli: "podman",
      socket: "/run/podman.sock",
      host: "",
      sudo: true,
    });
    expect(listParams(calls).at(-1)!).toMatchObject({ cli: "podman", socket: "/run/podman.sock", sudo: true });

    // 弹层回传完整草稿：sudo 字段不被 cli/socket/host 编辑丢掉。
    api.applyEngineSettings({ cli: "docker", socket: "", host: "", sudo: true });
    await flushPromises();
    expect(loadDockerEngineSettings("conn-1").sudo).toBe(true);
    wrapper.unmount();
  });

  it("never sends sudo for the local target even with a stored residual", async () => {
    saveDockerEngineSettings("local", { cli: "", socket: "", host: "", sudo: true });
    const calls = installHost();
    const { wrapper, api } = await mountHarness({ targetMode: "local" });
    expect(listParams(calls)[0]!).toMatchObject({ target: "local" });
    expect(listParams(calls)[0]!).not.toHaveProperty("sudo");

    calls.length = 0;
    api.setSudoMode(false);
    await flushPromises();
    expect(calls).toHaveLength(0);
    expect(api.engineSettings.value.sudo).toBe(true);
    wrapper.unmount();
  });

  it("only samples running containers for stats", async () => {
    const calls = installHost();
    const { wrapper } = await mountHarness();
    await flushPromises();
    const stats = calls.filter((call) => call.method === "docker/stats").at(-1);
    expect(stats?.params).toMatchObject({ containerIds: ["c1"] });
    wrapper.unmount();
  });

  it("re-probes when the workbench target changes", async () => {
    const calls = installHost();
    const { wrapper } = await mountHarness();
    calls.length = 0;
    await wrapper.setProps({ sessionId: "s2", connectionId: "conn-2" });
    await flushPromises();
    expect(listParams(calls)[0]!).toMatchObject({ sessionId: "s2" });
    wrapper.unmount();
  });
});
