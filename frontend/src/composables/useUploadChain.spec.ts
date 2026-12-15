// @vitest-environment happy-dom
// issue #197 回归守卫：文件拖入终端/SFTP 面板点亮「上传」悬浮层后，未放下
// （dragleave/dragend 取消路径）必须恢复拖入前状态。旧实现用 `@dragleave.self`
// 拦截子元素间冒泡的 leave，结果经子元素把文件拖出面板/拖出窗口的那次 leave
// 被吞掉，面板永久停留在上传页。这里用模拟 DragEvent 走真实 DOM 子树验证
// onSftpDragEnter/onSftpDragLeave/onTerminalDragEnter/onTerminalDragLeave 的
// 完整生命周期，不需要真实文件。
import { createApp, defineComponent, h, ref, type Ref } from "vue";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DropRootEntry } from "../lib/dropEntries";
import { useUploadChain } from "./useUploadChain";

/** 在有组件实例的 setup 内运行（composable 注册 onBeforeUnmount，裸调用会
 * 产生 Vue warning）。 */
function insideComponent<T>(fn: () => T): T {
  let result!: T;
  const app = createApp(defineComponent({
    setup() {
      result = fn();
      return () => h("div");
    },
  }));
  app.mount(document.createElement("div"));
  return result;
}

/** 最小 DragEvent 替身：处理器只读 dataTransfer.types / relatedTarget / currentTarget。 */
function fakeDragEvent(init: { types?: string[]; relatedTarget?: EventTarget | null; currentTarget: EventTarget | null }): DragEvent {
  return {
    dataTransfer: init.types ? { types: init.types } : undefined,
    relatedTarget: init.relatedTarget ?? null,
    currentTarget: init.currentTarget,
  } as unknown as DragEvent;
}

/** 面板 > 子元素 > 孙元素 的真实 DOM 子树，模拟 SFTP/终端面板内部结构。 */
function buildPaneTree() {
  const pane = document.createElement("section");
  const child = document.createElement("div");
  const grandchild = document.createElement("span");
  child.appendChild(grandchild);
  pane.appendChild(child);
  document.body.appendChild(pane);
  return { pane, child, grandchild };
}

/** 挂载上传链，drag 高亮 ref 随返回值透出便于断言；overrides 覆盖门禁输入。 */
function mountUploadChain(overrides?: { sftpPaneOpen?: boolean; duplicatePolicy?: "rename" | "ask" | "overwrite"; sessionId?: string; limit?: number }) {
  const dragActive = ref(false);
  const terminalDragActive = ref(false);
  const duplicatePolicy: Ref<"rename" | "ask" | "overwrite"> = ref(overrides?.duplicatePolicy ?? "rename");
  const session = ref<{ sessionId?: string } | undefined>(overrides?.sessionId ? { sessionId: overrides.sessionId } : undefined);
  const connected = ref(true);
  const uploadSource = vi.fn(async (_name: string, _size: number, _read: unknown, _resume?: unknown, _targetDir?: string, _options?: unknown): Promise<boolean> => true);
  const loadDirectory = vi.fn(async () => undefined);
  const showNotice = vi.fn();
  const showError = vi.fn();
  const chain = insideComponent(() => useUploadChain({
    t: (key) => key,
    showNotice,
    showError,
    session,
    connected,
    canWrite: ref(true),
    currentPath: ref("/root"),
    sftpHomePath: ref("/home/demo"),
    terminalCwd: ref(""),
    sftpNameEncodingState: ref("auto"),
    dragActive,
    terminalDragActive,
    sftpPaneOpen: ref(overrides?.sftpPaneOpen ?? false),
    terminalTransferBusy: ref(false),
    uploadSource,
    loadTransferConcurrency: () => overrides?.limit ?? 3,
    loadTransferMaxActive: () => overrides?.limit ?? 3,
    loadTransferDuplicatePolicy: () => duplicatePolicy.value,
    transferDuplicateState: duplicatePolicy,
    transferTasks: {},
    terminal: () => undefined,
    loadDirectory,
    openTransferPanel: vi.fn(),
    joinRemote: (parent: string, name: string) => `${parent}/${name}`,
    sudoUpload: () => false,
  }));
  return { chain, uploadSource, loadDirectory, dragActive, terminalDragActive, duplicatePolicy, session, connected, showNotice, showError };
}

describe("useUploadChain drag highlight lifecycle (issue #197)", () => {
  it("SFTP pane: highlight survives child-to-child moves and resets once the drag leaves through a child without dropping", () => {
    const { chain, dragActive } = mountUploadChain();
    const { pane, child, grandchild } = buildPaneTree();

    // 拖入面板：点亮「上传」悬浮层。
    chain.onSftpDragEnter(fakeDragEvent({ types: ["Files"], currentTarget: pane }));
    expect(dragActive.value).toBe(true);

    // 在面板子树内移动（面板→子元素、子元素→孙元素）：冒泡 leave 不熄灭、不闪烁。
    chain.onSftpDragLeave(fakeDragEvent({ relatedTarget: child, currentTarget: pane }));
    expect(dragActive.value).toBe(true);
    chain.onSftpDragLeave(fakeDragEvent({ relatedTarget: grandchild, currentTarget: pane }));
    expect(dragActive.value).toBe(true);

    // 未放下拖走（经子元素离开面板）：relatedTarget 指向面板外 → 恢复。
    const outside = document.createElement("button");
    document.body.appendChild(outside);
    chain.onSftpDragLeave(fakeDragEvent({ relatedTarget: outside, currentTarget: pane }));
    expect(dragActive.value).toBe(false);
  });

  it("SFTP pane: leaving the window or cancelling the drag (null relatedTarget) also resets the highlight", () => {
    const { chain, dragActive } = mountUploadChain();
    const { pane } = buildPaneTree();

    chain.onSftpDragEnter(fakeDragEvent({ types: ["Files"], currentTarget: pane }));
    expect(dragActive.value).toBe(true);
    // 拖出浏览器窗口 / Esc 取消：最后一次 dragleave relatedTarget 为空。
    chain.onSftpDragLeave(fakeDragEvent({ currentTarget: pane }));
    expect(dragActive.value).toBe(false);
  });

  it("SFTP pane: non-file drags (text/elements) never light the highlight in the first place", () => {
    const { chain, dragActive } = mountUploadChain();
    const { pane } = buildPaneTree();

    chain.onSftpDragEnter(fakeDragEvent({ types: ["text/plain"], currentTarget: pane }));
    expect(dragActive.value).toBe(false);
  });

  it("terminal pane: highlight follows the same enter/leave lifecycle and respects the drop gate", () => {
    const { chain, terminalDragActive } = mountUploadChain();
    const { pane, child } = buildPaneTree();

    // 门禁通过（connected+canWrite+空闲+面板关闭）：拖入点亮。
    chain.onTerminalDragEnter(fakeDragEvent({ types: ["Files"], currentTarget: pane }));
    expect(terminalDragActive.value).toBe(true);
    // 子元素间路过不熄灭。
    chain.onTerminalDragLeave(fakeDragEvent({ relatedTarget: child, currentTarget: pane }));
    expect(terminalDragActive.value).toBe(true);
    // 未放下拖走：恢复。
    chain.onTerminalDragLeave(fakeDragEvent({ currentTarget: pane }));
    expect(terminalDragActive.value).toBe(false);

    // SFTP 面板打开时终端拒收（可见落点是面板）：拖入不再点亮。
    const paneOpen = mountUploadChain({ sftpPaneOpen: true });
    paneOpen.chain.onTerminalDragEnter(fakeDragEvent({ types: ["Files"], currentTarget: pane }));
    expect(paneOpen.terminalDragActive.value).toBe(false);
  });
});

// issue #284：覆盖策略下的重复目标预检完全无法改变解析结果，却让每个文件
// 白付一次 stat 往返；小文件批量覆盖上传按文件数放大这笔开销。
describe("resolveUploadDuplicateName duplicate-target probe (issue #284)", () => {
  afterEach(() => {
    delete (window as { dbxPlugin?: unknown }).dbxPlugin;
  });

  /** 替换宿主桥：记录调用方法名，按 method 返回桩结果。 */
  function stubInvoke(result: (method: string) => unknown) {
    const invoke = vi.fn(async (method: string) => result(method));
    window.dbxPlugin = { invoke } as unknown as DbxPluginApi;
    return invoke;
  }

  it("overwrite policy: no exists probe, the original name is used as-is", async () => {
    const invoke = stubInvoke(() => ({ exists: true }));
    const { chain } = mountUploadChain({ duplicatePolicy: "overwrite", sessionId: "s1" });

    await expect(chain.resolveUploadDuplicateName("a.bin", "/root")).resolves.toEqual({ name: "a.bin", proceed: true, prechecked: true });
    expect(invoke).not.toHaveBeenCalled();
  });

  it("rename policy still probes and asks the sidecar for a free name", async () => {
    const invoke = stubInvoke((method) => (method === "sftp/exists" ? { exists: true } : { name: "a(1).bin" }));
    const { chain } = mountUploadChain({ duplicatePolicy: "rename", sessionId: "s1" });

    await expect(chain.resolveUploadDuplicateName("a.bin", "/root")).resolves.toEqual({ name: "a(1).bin", proceed: true, prechecked: true });
    expect(invoke.mock.calls.map(([method]) => method)).toEqual(["sftp/exists", "sftp/rename-unique"]);
  });

  it("rename policy: an absent target costs exactly one probe", async () => {
    const invoke = stubInvoke(() => ({ exists: false }));
    const { chain } = mountUploadChain({ duplicatePolicy: "rename", sessionId: "s1" });

    await expect(chain.resolveUploadDuplicateName("a.bin", "/root")).resolves.toEqual({ name: "a.bin", proceed: true, prechecked: true });
    expect(invoke.mock.calls.map(([method]) => method)).toEqual(["sftp/exists"]);
  });

  it("ask policy: once the batch decided overwrite, later files skip the probe", async () => {
    const invoke = stubInvoke(() => ({ exists: true }));
    const { chain } = mountUploadChain({ duplicatePolicy: "ask", sessionId: "s1" });

    // 首个撞名文件仍要探测并提问；「应用到全部」选覆盖后决策落到批次。
    const first = chain.resolveUploadDuplicateName("a.bin", "/root");
    await vi.waitFor(() => expect(chain.uploadDuplicatePrompt.value).not.toBeNull());
    chain.uploadDuplicateApplyAll.value = true;
    chain.resolveUploadDuplicate("overwrite");
    await expect(first).resolves.toEqual({ name: "a.bin", proceed: true, prechecked: true });
    expect(invoke.mock.calls.map(([method]) => method)).toEqual(["sftp/exists"]);

    invoke.mockClear();
    await expect(chain.resolveUploadDuplicateName("b.bin", "/root")).resolves.toEqual({ name: "b.bin", proceed: true, prechecked: true });
    expect(invoke).not.toHaveBeenCalled();
  });
});

// issue #353：Finder/Explorer 复制文件夹粘贴时，`clipboardData.files` 里只有
// 一个 0 字节 File（目录占位），真正的目录树在 items[].webkitGetAsEntry()
// 里。旧实现只走 files 车道，把目录当空文件上传；这里守住粘贴入口与拖拽共用
// 同一条目录遍历，根目录走文件夹上传管线。
//
// issue #362：0.7.20 曾在这里改用 getAsFileSystemHandle()（File System Access），
// 随后 Windows 宿主上粘贴上传会让 DBX 重载/重启——那次调用要经浏览器进程的
// 权限机制，而 webkitGetAsEntry 只读页面已经拿到的条目。粘贴入口不得再
// 触碰 File System Access。
describe("onSftpClipboardPaste (issue #353, #362)", () => {
  afterEach(() => {
    delete (window as { dbxPlugin?: unknown }).dbxPlugin;
  });

  function stubInvoke(result: (method: string) => unknown = (method) => (method === "sftp/exists" ? { exists: false } : undefined)) {
    const invoke = vi.fn(async (method: string, _params?: unknown) => result(method));
    window.dbxPlugin = { invoke } as unknown as DbxPluginApi;
    return invoke;
  }

  /** 最小 ClipboardEvent 替身：处理器只读 clipboardData / preventDefault / stopPropagation。 */
  function fakePasteEvent(data: { files?: File[]; items?: unknown[] }): ClipboardEvent {
    return {
      clipboardData: data,
      preventDefault: vi.fn(),
      stopPropagation: vi.fn(),
    } as unknown as ClipboardEvent;
  }

  function fileEntry(fullPath: string, file: File): DropRootEntry {
    return { isFile: true, isDirectory: false, fullPath, name: file.name, file: (success) => success(file) };
  }

  function directoryEntry(fullPath: string, children: DropRootEntry[]): DropRootEntry {
    return {
      isFile: false,
      isDirectory: true,
      fullPath,
      name: fullPath.split("/").pop() || fullPath,
      createReader: () => {
        let batched = false;
        return {
          // readEntries 每批一交（≤100），交完即空批结束。
          readEntries: (success) => {
            if (batched) success([]);
            batched = true;
            success(children);
          },
        };
      },
    };
  }

  /** uploadSource 替身不声明形参，调用记录要先断言成元组才能取首参。 */
  function uploadedNames(uploadSource: { mock: { calls: unknown[][] } }): string[] {
    return uploadSource.mock.calls.map((call) => (call as unknown as [string])[0]);
  }

  it("traverses the pasted directory via webkitGetAsEntry and uploads its files instead of the directory placeholder", async () => {
    const invoke = stubInvoke();
    const { chain, uploadSource } = mountUploadChain({ sessionId: "s1" });
    const pasted = new File(["png"], "a.png", { type: "image/png" });
    const event = fakePasteEvent({
      // Chromium 对目录粘贴暴露的 File 是 0 字节占位。
      files: [new File([], "shots")],
      items: [{ kind: "file", webkitGetAsEntry: () => directoryEntry("/shots", [fileEntry("/shots/a.png", pasted)]) }],
    });

    chain.onSftpClipboardPaste(event);

    await vi.waitFor(() => expect(uploadSource).toHaveBeenCalledTimes(1));
    const [name, size, , , targetDir] = uploadSource.mock.calls[0] as unknown as [string, number, unknown, unknown, string?];
    expect(name).toBe("a.png");
    expect(size).toBe(pasted.size);
    expect(targetDir).toBe("/root/shots");
    expect(event.preventDefault).toHaveBeenCalled();
    expect(invoke.mock.calls.map(([method, params]) => [method, (params as { path?: string }).path])).toContainEqual(["sftp/createDirectory", "/root/shots"]);
  });

  it("never asks the File System Access API for a handle, even when the browser offers it", async () => {
    stubInvoke();
    const { chain, uploadSource } = mountUploadChain({ sessionId: "s1" });
    const files = [new File(["a"], "a.txt"), new File(["bb"], "b.txt")];
    const getAsFileSystemHandle = vi.fn();
    const event = fakePasteEvent({
      files,
      items: files.map((file) => ({ kind: "file", getAsFileSystemHandle, webkitGetAsEntry: () => fileEntry(`/${file.name}`, file) })),
    });

    chain.onSftpClipboardPaste(event);

    await vi.waitFor(() => expect(uploadSource).toHaveBeenCalledTimes(2));
    expect(getAsFileSystemHandle).not.toHaveBeenCalled();
    expect(uploadedNames(uploadSource)).toEqual(["a.txt", "b.txt"]);
    // 纯文件不进文件夹管线：不建目录。
    expect(window.dbxPlugin.invoke).not.toHaveBeenCalled();
  });

  it("falls back to the files lane when the engine has no webkitGetAsEntry (WKWebView)", async () => {
    stubInvoke();
    const { chain, uploadSource } = mountUploadChain({ sessionId: "s1" });
    const file = new File(["x"], "x.txt");
    const getAsFileSystemHandle = vi.fn();
    const event = fakePasteEvent({ files: [file], items: [{ kind: "file", getAsFileSystemHandle }] });

    chain.onSftpClipboardPaste(event);

    await vi.waitFor(() => expect(uploadSource).toHaveBeenCalledTimes(1));
    expect(uploadedNames(uploadSource)).toEqual(["x.txt"]);
    expect(getAsFileSystemHandle).not.toHaveBeenCalled();
  });

  it("still uploads plain files when the entry scan comes back empty", async () => {
    stubInvoke();
    const { chain, uploadSource } = mountUploadChain({ sessionId: "s1" });
    const file = new File(["z"], "z.txt");
    const event = fakePasteEvent({ files: [file], items: [{ kind: "file", webkitGetAsEntry: () => null }] });

    chain.onSftpClipboardPaste(event);

    await vi.waitFor(() => expect(uploadSource).toHaveBeenCalledTimes(1));
    expect(uploadedNames(uploadSource)).toEqual(["z.txt"]);
  });

  it("reads root entries synchronously inside the paste handler", async () => {
    stubInvoke();
    const { chain, uploadSource } = mountUploadChain({ sessionId: "s1" });
    // 剪贴板条目列表随事件失效：处理器返回后再取条目必须抛错。
    let live = true;
    const file = new File(["y"], "y.txt");
    const entry = fileEntry("/y.txt", file);
    const webkitGetAsEntry = vi.fn(() => {
      if (!live) throw new Error("clipboard items expired");
      return entry;
    });

    chain.onSftpClipboardPaste(fakePasteEvent({ files: [file], items: [{ kind: "file", webkitGetAsEntry }] }));
    live = false;

    await vi.waitFor(() => expect(uploadSource).toHaveBeenCalledTimes(1));
    expect(webkitGetAsEntry).toHaveBeenCalledTimes(1);
    expect(uploadedNames(uploadSource)).toEqual(["y.txt"]);
  });

  it("ignores text-only paste events", () => {
    stubInvoke();
    const { chain, uploadSource } = mountUploadChain({ sessionId: "s1" });
    const event = fakePasteEvent({ files: [], items: [{ kind: "string" }] });

    chain.onSftpClipboardPaste(event);

    expect(event.preventDefault).not.toHaveBeenCalled();
    expect(uploadSource).not.toHaveBeenCalled();
  });
});

describe("upload chain per-item tolerance (W06)", () => {
  afterEach(() => {
    delete (window as { dbxPlugin?: unknown }).dbxPlugin;
  });

  function plainPaste(files: File[]): ClipboardEvent {
    return { clipboardData: { files }, preventDefault: vi.fn(), stopPropagation: vi.fn() } as unknown as ClipboardEvent;
  }

  it("continues remaining files when one fails and reports the partial count", async () => {
    window.dbxPlugin = { invoke: vi.fn(async () => undefined) } as unknown as DbxPluginApi;
    const { chain, uploadSource, session, showNotice, showError } = mountUploadChain({ sessionId: "s1" });
    uploadSource.mockImplementation(async (name: string) => {
      if (name === "a.txt") throw new Error("sftp: denied");
      return true;
    });

    chain.onSftpClipboardPaste(plainPaste([new File(["a"], "a.txt"), new File(["b"], "b.txt")]));

    await vi.waitFor(() => expect(showNotice).toHaveBeenCalledWith("uploadBatch.partial"));
    expect(uploadSource).toHaveBeenCalledTimes(2);
    expect(showError).toHaveBeenCalledTimes(1);
    expect(session.value?.sessionId).toBe("s1");
  });

  it("stops dispatching the rest of the batch on a fatal session loss", async () => {
    window.dbxPlugin = { invoke: vi.fn(async () => undefined) } as unknown as DbxPluginApi;
    const { chain, uploadSource, session, showNotice, showError } = mountUploadChain({ sessionId: "s1", limit: 1 });
    uploadSource.mockImplementation(async () => {
      session.value = undefined;
      throw new Error("connection lost");
    });

    chain.onSftpClipboardPaste(plainPaste([new File(["a"], "a.txt"), new File(["b"], "b.txt")]));

    await vi.waitFor(() => expect(showError).toHaveBeenCalled());
    expect(uploadSource).toHaveBeenCalledTimes(1);
    expect(showNotice).not.toHaveBeenCalled();
  });

  it("counts a user-cancelled item as skipped while the rest of the batch continues", async () => {
    window.dbxPlugin = { invoke: vi.fn(async () => undefined) } as unknown as DbxPluginApi;
    const { chain, uploadSource, showNotice } = mountUploadChain({ sessionId: "s1" });
    uploadSource.mockImplementation(async (name: string) => {
      if (name === "a.txt") throw Object.assign(new Error("cancelled"), { code: "transfer-cancelled" });
      return true;
    });

    chain.onSftpClipboardPaste(plainPaste([new File(["a"], "a.txt"), new File(["b"], "b.txt")]));

    await vi.waitFor(() => expect(showNotice).toHaveBeenCalled());
    expect(uploadSource).toHaveBeenCalledTimes(2);
    const notice = String(showNotice.mock.calls[0]?.[0] ?? "");
    expect(notice).toContain("uploaded");
    expect(notice).toContain("uploadBatch.skipped");
  });

  it("treats connected=false with a surviving session object as fatal", async () => {
    window.dbxPlugin = { invoke: vi.fn(async () => undefined) } as unknown as DbxPluginApi;
    const { chain, uploadSource, connected, session, showNotice, showError } = mountUploadChain({ sessionId: "s1", limit: 1 });
    uploadSource.mockImplementation(async () => {
      connected.value = false;
      throw new Error("sftp: open failed: permission denied");
    });

    chain.onSftpClipboardPaste(plainPaste([new File(["a"], "a.txt"), new File(["b"], "b.txt")]));

    await vi.waitFor(() => expect(showError).toHaveBeenCalled());
    expect(uploadSource).toHaveBeenCalledTimes(1);
    expect(session.value?.sessionId).toBe("s1");
    expect(showNotice).not.toHaveBeenCalled();
  });

  it("drop lane passes forceAskDuplicates for bare files", async () => {
    const { chain, uploadSource } = mountUploadChain({ sessionId: "s1" });
    const event = { dataTransfer: { types: ["Files"], files: [new File(["x"], "x.txt")] }, preventDefault: vi.fn() } as unknown as DragEvent;

    chain.onDrop(event);

    await vi.waitFor(() => expect(uploadSource).toHaveBeenCalledTimes(1));
    expect(uploadSource.mock.calls[0]![5]).toMatchObject({ forceAskDuplicates: true, reserved: expect.any(Set) });
  });
});
