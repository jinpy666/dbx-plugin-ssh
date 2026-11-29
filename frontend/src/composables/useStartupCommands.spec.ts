// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { flushPromises } from "@vue/test-utils";
import { ref } from "vue";
import { useStartupCommands } from "./useStartupCommands";
import { pluginStore } from "../lib/pluginStore";
import {
  STARTUP_COMMAND_MAX,
  STARTUP_COMMANDS_STORE_KEY,
  STARTUP_DELAY_DEFAULT_MS,
  STARTUP_DELAY_MAX_MS,
} from "../lib/startupCommands";

// 连接级启动命令（P0-4，自 SettingsDialog 纯搬移）：镜像播种/收敛
// （storage-sync 批 2）与行内增量持久化。sidecar 偏好用内存桩模拟读写。

let prefsStore: Record<string, unknown>;
let invoke: ReturnType<typeof vi.fn>;
let onError: Mock<(cause: unknown) => void>;
let connectionId: ReturnType<typeof ref<string | undefined>>;

function installDbx(options: { getThrows?: boolean } = {}) {
  invoke = vi.fn(async (method: string, params?: unknown) => {
    if (method === "local/preferences/get") {
      if (options.getThrows) throw new Error("preferences unavailable");
      return { startup_commands: prefsStore };
    }
    if (method === "local/preferences/set") {
      prefsStore = (params as { startup_commands: Record<string, unknown> }).startup_commands;
      return null;
    }
    return null;
  });
  vi.stubGlobal("dbxPlugin", { invoke });
}

function mount() {
  return useStartupCommands({ connectionId: () => connectionId.value, onError: (cause: unknown) => onError(cause) });
}

function setCalls() {
  return invoke.mock.calls.filter((call) => call[0] === "local/preferences/set");
}

const rows = (count: number) =>
  Array.from({ length: count }, (_, index) => ({ command: `echo ${index}`, delayMs: 300, enabled: true }));

beforeEach(() => {
  prefsStore = {};
  connectionId = ref<string | undefined>("conn-1");
  onError = vi.fn<(cause: unknown) => void>();
  pluginStore.removeItem(STARTUP_COMMANDS_STORE_KEY);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("useStartupCommands load seeding", () => {
  it("seeds the mirror from the sidecar when the connection was never migrated", async () => {
    prefsStore = {
      "conn-1": { enabled: true, commands: [{ command: "cd /srv", delayMs: 300, enabled: true }] },
    };
    installDbx();
    const { startupEnabled, startupCommands, loadStartupCommands } = mount();
    await loadStartupCommands();

    expect(startupEnabled.value).toBe(true);
    expect(startupCommands.value).toEqual([{ command: "cd /srv", delayMs: 300, enabled: true }]);
    const mirror = JSON.parse(pluginStore.getItem(STARTUP_COMMANDS_STORE_KEY) as string) as Record<string, unknown>;
    expect(mirror["conn-1"]).toEqual({ enabled: true, commands: [{ command: "cd /srv", delayMs: 300, enabled: true }] });
    // 播种只写镜像，不回写 sidecar。
    expect(setCalls()).toHaveLength(0);
  });

  it("lets a drifted mirror win and pushes it back while preserving other connections", async () => {
    prefsStore = {
      "conn-1": { enabled: false, commands: [] },
      "conn-2": { enabled: true, commands: [{ command: "other", delayMs: 300, enabled: true }] },
    };
    pluginStore.setItem(
      STARTUP_COMMANDS_STORE_KEY,
      JSON.stringify({ "conn-1": { enabled: true, commands: [{ command: "echo hi", delayMs: 500, enabled: true }] } }),
    );
    installDbx();
    const { startupEnabled, startupCommands, loadStartupCommands } = mount();
    await loadStartupCommands();

    expect(startupEnabled.value).toBe(true);
    expect(startupCommands.value).toEqual([{ command: "echo hi", delayMs: 500, enabled: true }]);
    const [set] = setCalls();
    expect(set).toBeDefined();
    const payload = (set![1] as { startup_commands: Record<string, unknown> }).startup_commands;
    expect(payload["conn-1"]).toEqual({ enabled: true, commands: [{ command: "echo hi", delayMs: 500, enabled: true }] });
    expect(payload["conn-2"]).toEqual({ enabled: true, commands: [{ command: "other", delayMs: 300, enabled: true }] });
  });

  it("falls back to the mirror when the sidecar preferences call fails", async () => {
    pluginStore.setItem(
      STARTUP_COMMANDS_STORE_KEY,
      JSON.stringify({ "conn-1": { enabled: true, commands: [{ command: "mirror-only", delayMs: 300, enabled: true }] } }),
    );
    installDbx({ getThrows: true });
    const { startupEnabled, startupCommands, loadStartupCommands } = mount();
    await loadStartupCommands();

    expect(startupEnabled.value).toBe(true);
    expect(startupCommands.value?.map((row: { command: string }) => row.command)).toEqual(["mirror-only"]);
    expect(onError).not.toHaveBeenCalled();
  });

  it("does nothing without a connection id", async () => {
    connectionId.value = undefined;
    installDbx();
    const { loadStartupCommands } = mount();
    await loadStartupCommands();
    expect(invoke).not.toHaveBeenCalled();
    expect(pluginStore.getItem(STARTUP_COMMANDS_STORE_KEY)).toBeNull();
  });
});

describe("useStartupCommands mutations", () => {
  async function mountLoaded(config = { enabled: false, commands: [] as Array<{ command: string; delayMs: number; enabled: boolean }> }) {
    prefsStore = { "conn-1": config };
    pluginStore.removeItem(STARTUP_COMMANDS_STORE_KEY);
    installDbx();
    const api = mount();
    await api.loadStartupCommands();
    return api;
  }

  it("adds a starter row when enabling an empty config and persists immediately", async () => {
    const { startupEnabled, startupCommands, setStartupEnabled } = await mountLoaded();
    await setStartupEnabled(true);
    expect(startupEnabled.value).toBe(true);
    expect(startupCommands.value).toEqual([{ command: "", delayMs: STARTUP_DELAY_DEFAULT_MS, enabled: true }]);
    const [set] = setCalls();
    expect((set![1] as { startup_commands: Record<string, unknown> }).startup_commands["conn-1"]).toEqual({
      enabled: true,
      commands: [{ command: "", delayMs: STARTUP_DELAY_DEFAULT_MS, enabled: true }],
    });
  });

  it("caps the command list at the sidecar limit", async () => {
    const { startupCommands, applyStartupConfig, addStartupEntry } = await mountLoaded();
    applyStartupConfig({ enabled: true, commands: rows(STARTUP_COMMAND_MAX) });
    const callsBefore = setCalls().length;
    addStartupEntry();
    expect(startupCommands.value).toHaveLength(STARTUP_COMMAND_MAX);
    expect(setCalls()).toHaveLength(callsBefore);
  });

  it("removes, moves, and updates rows with persistence after each change", async () => {
    const { startupCommands, applyStartupConfig, removeStartupEntry, moveStartupEntry, updateStartupEntry } =
      await mountLoaded();
    applyStartupConfig({ enabled: true, commands: rows(3) });

    removeStartupEntry(1);
    await flushPromises();
    expect(startupCommands.value.map((row: { command: string }) => row.command)).toEqual(["echo 0", "echo 2"]);
    expect(setCalls()).toHaveLength(1);

    moveStartupEntry(0, 1);
    await flushPromises();
    expect(startupCommands.value.map((row: { command: string }) => row.command)).toEqual(["echo 2", "echo 0"]);
    expect(setCalls()).toHaveLength(2);

    // 越界移动是 no-op，不产生额外写入。
    moveStartupEntry(0, -1);
    await flushPromises();
    expect(startupCommands.value.map((row: { command: string }) => row.command)).toEqual(["echo 2", "echo 0"]);
    expect(setCalls()).toHaveLength(2);

    updateStartupEntry(1, { command: "pwd", delayMs: 900 });
    await flushPromises();
    expect(startupCommands.value[1]).toEqual({ command: "pwd", delayMs: 900, enabled: true });
    expect(setCalls()).toHaveLength(3);
    const payload = (setCalls()[2]![1] as { startup_commands: Record<string, { commands: unknown[] }> })
      .startup_commands["conn-1"]!;
    expect(payload.commands).toHaveLength(2);
  });

  it("clamps delay input to the default/lower and upper bounds", async () => {
    const { clampStartupDelayInput } = await mountLoaded();
    expect(clampStartupDelayInput("")).toBe(STARTUP_DELAY_DEFAULT_MS);
    expect(clampStartupDelayInput("abc")).toBe(STARTUP_DELAY_DEFAULT_MS);
    expect(clampStartupDelayInput("0")).toBe(STARTUP_DELAY_DEFAULT_MS);
    expect(clampStartupDelayInput("-100")).toBe(STARTUP_DELAY_DEFAULT_MS);
    expect(clampStartupDelayInput("500")).toBe(500);
    expect(clampStartupDelayInput(String(STARTUP_DELAY_MAX_MS + 1))).toBe(STARTUP_DELAY_MAX_MS);
  });
});
