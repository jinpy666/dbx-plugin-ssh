// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { flushPromises, mount } from "@vue/test-utils";
import DockerFilesPane from "./DockerFilesPane.vue";

// Docker 容器文件面板（B4 只读 + B6 写/删）：目录浏览、隐藏文件开关、目录内
// 搜索、文本预览、删除确认状态机与本地目标附加确认参数。协议归一/只读拒绝
// 在 sidecar，纯解析在 lib/dockerFiles.spec；这里锁组件编排与呈现。

const t = (key: string, values?: Record<string, string | number>) =>
  values ? `${key}|${JSON.stringify(values)}` : key;

type Listing = { path: string; entries: Array<{ name: string; kind: string; size?: number }> };

function mountPane(options: { target?: string; listings?: Record<string, Listing>; readError?: boolean } = {}) {
  const listings: Record<string, Listing> = options.listings ?? {
    "/": {
      path: "/",
      entries: [
        { name: "etc", kind: "dir" },
        { name: "app.log", kind: "file", size: 2048 },
        { name: ".env", kind: "file", size: 10 },
      ],
    },
    "/etc": { path: "/etc", entries: [{ name: "passwd", kind: "file", size: 100 }] },
  };
  const calls: Array<{ method: string; params: Record<string, unknown>; options?: unknown }> = [];
  const invoke = vi.fn(async (method: string, params: Record<string, unknown>, runOptions?: unknown) => {
    calls.push({ method, params, options: runOptions });
    if (method === "docker/files/list") return listings[String(params.path)] ?? { path: params.path, entries: [] };
    if (method === "docker/files/read") {
      if (options.readError) throw new Error("permission denied");
      return { dataBase64: btoa("hello"), size: 5, truncated: false };
    }
    if (method === "docker/files/download") {
      const offset = Number(params.offset ?? 0);
      const text = "hello".slice(offset);
      return { path: params.path, offset, nextOffset: offset + text.length, size: 5, dataBase64: btoa(text), eof: true };
    }
    return {};
  });
  const saveFile = vi.fn(async () => ({ path: "/tmp/app.log" }));
  vi.stubGlobal("dbxPlugin", { invoke, saveFile });
  const wrapper = mount(DockerFilesPane, {
    props: {
      t,
      target: { id: "c1", name: "web" },
      params: () => ({ target: options.target ?? "ssh", sessionId: "s1" }),
    },
    global: {
      stubs: {
        DockerFilePreview: {
          name: "DockerFilePreview",
          props: ["error", "entry", "content", "loading", "canEdit", "dirty"],
          template: "<div class='preview-stub' :data-error='error' :data-entry='entry ? entry.path : \"\"' />",
        },
      },
    },
  });
  return { wrapper, calls, invoke, saveFile };
}

const body = () => document.body;
const rowNames = (wrapper: ReturnType<typeof mountPane>["wrapper"]) =>
  wrapper.findAll(".docker-files-name").map((node) => node.text());
const row = (wrapper: ReturnType<typeof mountPane>["wrapper"], name: string) =>
  wrapper.findAll(".docker-files-row").find((node) => node.find(".docker-files-name").text() === name)!;

beforeEach(() => {
  vi.restoreAllMocks();
});

afterEach(() => {
  vi.unstubAllGlobals();
  document.body.innerHTML = "";
});

describe("DockerFilesPane download", () => {
  it("downloads a file through the chunked RPC and host.saveFile", async () => {
    const { wrapper, saveFile } = mountPane();
    await flushPromises();
    await row(wrapper, "app.log").find('[data-test="docker-file-download"]').trigger("click");
    await flushPromises();
    expect(saveFile).toHaveBeenCalledTimes(1);
    const [, bytes] = saveFile.mock.calls[0] as unknown as [unknown, Uint8Array];
    expect(new TextDecoder().decode(bytes)).toBe("hello");
    expect(wrapper.text()).not.toContain("docker.filesDownloadFailed");
    wrapper.unmount();
  });
});

describe("DockerFilesPane listing", () => {
  it("loads the root directory and hides dotfiles by default", async () => {
    const { wrapper, calls } = mountPane();
    await flushPromises();
    expect(calls[0]).toMatchObject({
      method: "docker/files/list",
      params: { containerId: "c1", path: "/", showHidden: false, sessionId: "s1" },
      options: { timeoutMs: 30_000 },
    });
    expect(rowNames(wrapper)).toEqual(["etc", "app.log"]);
    // 目录大小列显示占位而不是 0 B。
    expect(row(wrapper, "etc").find(".docker-files-size").text()).toBe("—");
    expect(row(wrapper, "app.log").find(".docker-files-size").text()).toBe("2.0 KiB");
    wrapper.unmount();
  });

  it("reloads with hidden entries when the toggle changes", async () => {
    const { wrapper, calls } = mountPane();
    await flushPromises();
    await wrapper.find(".docker-files-hidden input").setValue(true);
    await flushPromises();
    expect(calls.at(-1)).toMatchObject({ method: "docker/files/list", params: { showHidden: true } });
    // 排序为目录优先 + 名称自然序（点号在字母前）。
    expect(rowNames(wrapper)).toEqual(["etc", ".env", "app.log"]);
    wrapper.unmount();
  });

  it("filters the listing locally and explains an empty search", async () => {
    const { wrapper } = mountPane();
    await flushPromises();
    const search = wrapper.find("[data-test='docker-files-search']");
    await search.setValue("LOG");
    expect(rowNames(wrapper)).toEqual(["app.log"]);

    await search.setValue("zzz");
    expect(rowNames(wrapper)).toEqual([]);
    expect(wrapper.find(".docker-files-hint").text()).toBe("docker.filesNoMatch");
    wrapper.unmount();
  });

  it("navigates into a directory and back up", async () => {
    const { wrapper, calls } = mountPane();
    await flushPromises();
    await row(wrapper, "etc").find(".docker-files-open").trigger("click");
    await flushPromises();
    expect(calls.at(-1)).toMatchObject({ method: "docker/files/list", params: { path: "/etc" } });
    expect(rowNames(wrapper)).toEqual(["passwd"]);
    expect((wrapper.find(".docker-files-path").element as HTMLInputElement).value).toBe("/etc");

    await wrapper.find("[aria-label='docker.filesUp']").trigger("click");
    await flushPromises();
    expect(calls.at(-1)).toMatchObject({ method: "docker/files/list", params: { path: "/" } });
    wrapper.unmount();
  });

  it("surfaces load failures", async () => {
    const { wrapper, invoke } = mountPane();
    await flushPromises();
    invoke.mockRejectedValueOnce(new Error("docker unavailable"));
    await wrapper.find("[aria-label='docker.filesRefresh']").trigger("click");
    await flushPromises();
    expect(wrapper.find(".docker-files-error").text()).toContain("docker.filesLoadFailed");
    expect(wrapper.find(".docker-files-error").text()).toContain("docker unavailable");
    wrapper.unmount();
  });
});

describe("DockerFilesPane read and delete", () => {
  it("reads a file and marks its row active", async () => {
    const { wrapper, calls } = mountPane();
    await flushPromises();
    await row(wrapper, "app.log").find(".docker-files-open").trigger("click");
    await flushPromises();
    expect(calls.at(-1)).toMatchObject({
      method: "docker/files/read",
      params: { containerId: "c1", path: "/app.log", maxBytes: expect.any(Number) },
      options: { timeoutMs: 60_000 },
    });
    expect(row(wrapper, "app.log").classes()).toContain("docker-files-row--active");
    expect(wrapper.find(".preview-stub").exists()).toBe(true);
    wrapper.unmount();
  });

  it("reports read failures without selecting a preview", async () => {
    const { wrapper } = mountPane({ readError: true });
    await flushPromises();
    await row(wrapper, "app.log").find(".docker-files-open").trigger("click");
    await flushPromises();
    // 读取错误交给预览区的错误态（不是列表加载错误）。
    expect(wrapper.find(".preview-stub").attributes("data-error")).toContain("permission denied");
    wrapper.unmount();
  });

  it("asks for confirmation before deleting a file", async () => {
    const { wrapper, calls } = mountPane();
    await flushPromises();
    await row(wrapper, "app.log").find(".docker-files-delete").trigger("click");
    expect(wrapper.find(".docker-files-confirm-ok").exists()).toBe(true);
    expect(wrapper.text()).toContain("docker.filesDeleteConfirm");
    expect(wrapper.text()).toContain("/app.log");

    await wrapper.find(".docker-files-confirm-ok").trigger("click");
    await flushPromises();
    const del = calls.find((call) => call.method === "docker/files/delete")!;
    expect(del.params).toMatchObject({ containerId: "c1", path: "/app.log", recursive: false });
    expect(wrapper.find(".docker-files-hint").text()).toBe("docker.filesDeleted");
    wrapper.unmount();
  });

  it("marks directory deletes recursive and cancels without any RPC", async () => {
    const { wrapper, calls } = mountPane();
    await flushPromises();
    await row(wrapper, "etc").find(".docker-files-delete").trigger("click");
    expect(wrapper.text()).toContain("docker.filesDeleteRecursiveConfirm");

    await wrapper.find(".docker-files-confirm-cancel").trigger("click");
    expect(wrapper.find(".docker-files-confirm-ok").exists()).toBe(false);
    expect(calls.some((call) => call.method === "docker/files/delete")).toBe(false);

    await row(wrapper, "etc").find(".docker-files-delete").trigger("click");
    await wrapper.find(".docker-files-confirm-ok").trigger("click");
    await flushPromises();
    const del = calls.find((call) => call.method === "docker/files/delete")!;
    expect(del.params).toMatchObject({ path: "/etc", recursive: true });
    wrapper.unmount();
  });

  it("adds confirm:true for deletes against the local engine", async () => {
    const { wrapper, calls } = mountPane({ target: "local" });
    await flushPromises();
    await row(wrapper, "app.log").find(".docker-files-delete").trigger("click");
    await wrapper.find(".docker-files-confirm-ok").trigger("click");
    await flushPromises();
    const del = calls.find((call) => call.method === "docker/files/delete")!;
    expect(del.params).toMatchObject({ path: "/app.log", confirm: true });
    wrapper.unmount();
  });
});
