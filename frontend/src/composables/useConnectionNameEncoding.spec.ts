// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { ref } from "vue";
import { useConnectionNameEncoding } from "./useConnectionNameEncoding";
import { pluginStore } from "../lib/pluginStore";
import { NAME_ENCODING_OVERRIDES_STORE_KEY } from "../lib/connectionNameEncoding";

// 连接级 SFTP 文件名编码（M16，自 SettingsDialog 纯搬移）：覆盖全局
// `sftp_name_encoding`；缺省「跟随全局」不落盘。镜像播种/收敛语义与启动
// 命令同款（storage-sync 批 2），`local/preferences/set` 是整表替换。

let prefsStore: Record<string, unknown>;
let invoke: ReturnType<typeof vi.fn>;
let onError: Mock<(cause: unknown) => void>;
let connectionId: ReturnType<typeof ref<string | undefined>>;

function installDbx(options: { getThrows?: boolean } = {}) {
  invoke = vi.fn(async (method: string, params?: unknown) => {
    if (method === "local/preferences/get") {
      if (options.getThrows) throw new Error("preferences unavailable");
      return { sftp_name_encoding_overrides: prefsStore };
    }
    if (method === "local/preferences/set") {
      prefsStore = (params as { sftp_name_encoding_overrides: Record<string, unknown> })
        .sftp_name_encoding_overrides;
      return null;
    }
    return null;
  });
  vi.stubGlobal("dbxPlugin", { invoke });
}

function mount() {
  return useConnectionNameEncoding({ connectionId: () => connectionId.value, onError: (cause: unknown) => onError(cause) });
}

function setCalls() {
  return invoke.mock.calls.filter((call) => call[0] === "local/preferences/set");
}

const mirror = () =>
  JSON.parse(pluginStore.getItem(NAME_ENCODING_OVERRIDES_STORE_KEY) as string) as Record<string, unknown>;

beforeEach(() => {
  prefsStore = {};
  connectionId = ref<string | undefined>("conn-1");
  onError = vi.fn<(cause: unknown) => void>();
  pluginStore.removeItem(NAME_ENCODING_OVERRIDES_STORE_KEY);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("useConnectionNameEncoding load", () => {
  it("seeds the mirror from the sidecar override when the connection was never migrated", async () => {
    prefsStore = { "conn-1": "latin-1" };
    installDbx();
    const { connNameEncodingChoice, loadConnNameEncoding } = mount();
    await loadConnNameEncoding();

    expect(connNameEncodingChoice.value).toBe("latin-1");
    expect(mirror()["conn-1"]).toBe("latin-1");
    expect(setCalls()).toHaveLength(0);
  });

  it("shows follow when the sidecar has no override", async () => {
    prefsStore = {};
    installDbx();
    const { connNameEncodingChoice, loadConnNameEncoding } = mount();
    await loadConnNameEncoding();
    expect(connNameEncodingChoice.value).toBe("follow");
    expect(mirror()["conn-1"]).toBeNull();
  });

  it("lets a drifted mirror win and pushes it back while preserving other connections", async () => {
    prefsStore = { "conn-1": "latin-1", "conn-2": "auto" };
    pluginStore.setItem(NAME_ENCODING_OVERRIDES_STORE_KEY, JSON.stringify({ "conn-1": "auto" }));
    installDbx();
    const { connNameEncodingChoice, loadConnNameEncoding } = mount();
    await loadConnNameEncoding();

    expect(connNameEncodingChoice.value).toBe("auto");
    const [set] = setCalls();
    expect((set![1] as { sftp_name_encoding_overrides: Record<string, unknown> }).sftp_name_encoding_overrides).toEqual({
      "conn-1": "auto",
      "conn-2": "auto",
    });
  });

  it("does not write when the mirror already matches the sidecar", async () => {
    prefsStore = { "conn-1": "auto" };
    pluginStore.setItem(NAME_ENCODING_OVERRIDES_STORE_KEY, JSON.stringify({ "conn-1": "auto" }));
    installDbx();
    const { connNameEncodingChoice, loadConnNameEncoding } = mount();
    await loadConnNameEncoding();
    expect(connNameEncodingChoice.value).toBe("auto");
    expect(setCalls()).toHaveLength(0);
  });

  it("falls back to the mirror when the sidecar preferences call fails", async () => {
    pluginStore.setItem(NAME_ENCODING_OVERRIDES_STORE_KEY, JSON.stringify({ "conn-1": "latin-1" }));
    installDbx({ getThrows: true });
    const { connNameEncodingChoice, loadConnNameEncoding } = mount();
    await loadConnNameEncoding();
    expect(connNameEncodingChoice.value).toBe("latin-1");
    expect(onError).not.toHaveBeenCalled();
  });

  it("does nothing without a connection id", async () => {
    connectionId.value = undefined;
    installDbx();
    const { loadConnNameEncoding } = mount();
    await loadConnNameEncoding();
    expect(invoke).not.toHaveBeenCalled();
  });
});

describe("useConnectionNameEncoding set", () => {
  it("writes an explicit override to both the sidecar and the mirror", async () => {
    installDbx();
    prefsStore = { "conn-2": "auto" };
    const { connNameEncodingChoice, setConnNameEncoding } = mount();
    setConnNameEncoding("latin-1");
    expect(connNameEncodingChoice.value).toBe("latin-1");
    await vi.waitFor(() => expect(setCalls()).toHaveLength(1));

    expect((setCalls()[0]![1] as { sftp_name_encoding_overrides: Record<string, unknown> }).sftp_name_encoding_overrides).toEqual({
      "conn-1": "latin-1",
      "conn-2": "auto",
    });
    expect(mirror()["conn-1"]).toBe("latin-1");
  });

  it("removes the bucket entry when switching back to follow", async () => {
    installDbx();
    prefsStore = { "conn-1": "latin-1", "conn-2": "auto" };
    const { connNameEncodingChoice, setConnNameEncoding } = mount();
    setConnNameEncoding("follow");
    expect(connNameEncodingChoice.value).toBe("follow");
    await vi.waitFor(() => expect(setCalls()).toHaveLength(1));

    expect((setCalls()[0]![1] as { sftp_name_encoding_overrides: Record<string, unknown> }).sftp_name_encoding_overrides).toEqual({
      "conn-2": "auto",
    });
    // 镜像仍落条目（null = 跟随全局，视为已迁移）。
    expect(mirror()["conn-1"]).toBeNull();
  });

  it("reports persistence failures without losing the local choice", async () => {
    invoke = vi.fn(async (method: string) => {
      if (method === "local/preferences/get") return { sftp_name_encoding_overrides: {} };
      throw new Error("disk full");
    });
    vi.stubGlobal("dbxPlugin", { invoke });
    const { connNameEncodingChoice, setConnNameEncoding } = mount();
    setConnNameEncoding("auto");
    await vi.waitFor(() => expect(onError).toHaveBeenCalledTimes(1));
    expect(connNameEncodingChoice.value).toBe("auto");
  });
});
