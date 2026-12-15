// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ref } from "vue";
import { flushPromises } from "@vue/test-utils";
import { useFolderUpload } from "./useFolderUpload";
const ARCHIVE_COUNT = 200;
import { cancelExtractJob, extractProgress, resetExtractJobForTest } from "./useExtractJob";

// 文件夹上传（issue #78，W06 按顶层分卡）：选目录能力探测、顶层根冲突裁决
// （覆盖/重命名/取消 + 应用到本批）、归档车道按根分组（每个文件夹一条任务，
// 失败只影响该文件夹）、裸文件分流逐文件车道（ask 降级、sudo 车道、latin-1
// 回退）、逐项容错与致命错误停止。

type Entry = { name: string; relativePath: string; size: number; readChunk: (offset: number, length: number) => Promise<Uint8Array> };

function entry(relativePath: string, size = 3): Entry {
  return {
    name: relativePath.split("/").pop() ?? relativePath,
    relativePath,
    size,
    readChunk: async () => new Uint8Array(size),
  };
}

function mount(options: { policy?: "rename" | "ask" | "overwrite"; sudo?: boolean; encoding?: string; connected?: boolean; canWrite?: boolean; hasSession?: boolean; folderChoice?: "overwrite" | "rename" | undefined; uniqueRoot?: string; limit?: number } = {}) {
  const session = ref<{ sessionId?: string } | undefined>(options.hasSession === false ? undefined : { sessionId: "sess-1" });
  const connected = ref(options.connected ?? true);
  const canWrite = ref(options.canWrite ?? true);
  const currentPath = ref("/srv");
  const sftpNameEncodingState = ref(options.encoding ?? "auto");
  const invoke = vi.fn(async (method: string, params?: { path?: string; execId?: string; archivePath?: string }): Promise<unknown> => {
    if (method === "sftp/exists" || method === "sudo/exists") return { exists: false };
    if (method === "sftp/extract/probe") return { supported: true, tar: true, selfTest: true, enoughSpace: true };
    if (method === "sftp/extract") return { success: true, mode: "staged", entries: 1 };
    if (method === "sftp/rename-unique") return { name: options.uniqueRoot ?? "renamed" };
    return {};
  });
  vi.stubGlobal("dbxPlugin", { invoke });

  const deps = {
    t: (key: string, values?: Record<string, string | number>) => (values ? `${key}|${JSON.stringify(values)}` : key),
    showNotice: vi.fn(),
    showError: vi.fn(),
    session,
    connected,
    canWrite,
    currentPath,
    sftpNameEncodingState,
    batchTransferLimit: () => options.limit ?? 4,
    loadTransferDuplicatePolicy: () => options.policy ?? "rename",
    uploadSource: vi.fn(async (_name: string, _size: number, _read: unknown, _resume?: unknown, _targetDir?: string, _opts?: unknown) => true),
    resolveUploadDuplicateName: vi.fn(async (name: string, _targetDir?: string, _askOptions?: { forceAskDuplicates?: boolean }) => ({ name, proceed: true, prechecked: true })),
    askFolderConflict: vi.fn(async () => options.folderChoice ?? undefined),
    resetBatchDecision: vi.fn(),
    loadDirectory: vi.fn(async () => {}),
    openTransferPanel: vi.fn(),
    joinRemote: (parent: string, name: string) => `${parent}/${name}`,
    sudoUpload: () => options.sudo ?? false,
  };
  return { api: useFolderUpload(deps), deps, invoke, refs: { session, connected, canWrite, currentPath, sftpNameEncodingState } };
}

beforeEach(() => {
  vi.restoreAllMocks();
  resetExtractJobForTest();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("useFolderUpload chooser gating", () => {
  it("hides the entry until the browser reports webkitdirectory support", () => {
    const { api, deps } = mount();
    const click = vi.fn();
    api.folderUploadInput.value = { click } as unknown as HTMLInputElement;
    api.chooseFolderUpload();
    expect(deps.openTransferPanel).not.toHaveBeenCalled();
    expect(click).not.toHaveBeenCalled();

    api.folderUploadSupported.value = true;
    api.chooseFolderUpload();
    expect(deps.openTransferPanel).toHaveBeenCalledTimes(1);
    expect(click).toHaveBeenCalledTimes(1);
  });

  it("requires a connected writable session", () => {
    const disconnected = mount({ connected: false });
    disconnected.api.folderUploadSupported.value = true;
    const click = vi.fn();
    disconnected.api.folderUploadInput.value = { click } as unknown as HTMLInputElement;
    disconnected.api.chooseFolderUpload();
    expect(disconnected.deps.openTransferPanel).not.toHaveBeenCalled();
    expect(click).not.toHaveBeenCalled();

    const readOnly = mount({ canWrite: false });
    readOnly.api.folderUploadSupported.value = true;
    const readOnlyClick = vi.fn();
    readOnly.api.folderUploadInput.value = { click: readOnlyClick } as unknown as HTMLInputElement;
    readOnly.api.chooseFolderUpload();
    expect(readOnly.deps.openTransferPanel).not.toHaveBeenCalled();
  });
});

describe("useFolderUpload input wiring", () => {
  it("maps the FileList (with webkitRelativePath) and resets the input", async () => {
    const { api, deps } = mount();
    const file = {
      name: "a.txt",
      size: 3,
      webkitRelativePath: "dir/a.txt",
      slice: () => ({ arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer }),
    };
    const input = { files: [file], value: "C:\\fakepath\\dir" };
    api.onFolderUploadInput({ target: input } as unknown as Event);
    expect(input.value).toBe("");
    await flushPromises();
    expect(deps.uploadSource).toHaveBeenCalledTimes(1);
    const [name, , readChunk, , targetDir, uploadOptions] = deps.uploadSource.mock.calls[0]!;
    expect(String(name)).toMatch(/^\.sshx-upload-dir-[a-z0-9-]+\.tar$/);
    expect(targetDir).toBe("/srv");
    expect(uploadOptions).toMatchObject({ displayName: "dir", displayFolder: true });
    const header = await (readChunk as (offset: number, length: number) => Promise<Uint8Array>)(0, 1024);
    expect(new TextDecoder().decode(header)).toContain("dir/a.txt");
  });

  it("ignores an empty selection", () => {
    const { api, deps } = mount();
    api.onFolderUploadInput({ target: { files: [], value: "" } } as unknown as Event);
    expect(deps.uploadSource).not.toHaveBeenCalled();
    expect(deps.resetBatchDecision).not.toHaveBeenCalled();
  });
});

describe("useFolderUpload per-file lane", () => {
  it("ensures directories parent-first and uploads each file into its folder", async () => {
    const { api, deps, invoke } = mount({ encoding: "latin-1" });
    await api.uploadFolderFiles([entry("dir/a.txt"), entry("dir/sub/b.txt")]);

    expect(deps.resetBatchDecision).toHaveBeenCalledTimes(1);
    expect(deps.openTransferPanel).toHaveBeenCalledTimes(1);
    expect(invoke.mock.calls.filter(([method]) => method === "sftp/createDirectory").map(([, params]) => (params as { path: string }).path)).toEqual([
      "/srv/dir",
      "/srv/dir/sub",
    ]);
    expect(deps.uploadSource.mock.calls.map(([name, , , , targetDir]) => `${name}@${targetDir}`)).toEqual([
      "a.txt@/srv/dir",
      "b.txt@/srv/dir/sub",
    ]);
    expect(deps.loadDirectory).toHaveBeenCalledTimes(1);
    expect(api.folderUploadProgress.value).toBeUndefined();
    expect(deps.showNotice).toHaveBeenCalledWith('folderUpload.completed|{"count":2}');
  });

  it("skips duplicate probes for files in directories created by this batch", async () => {
    // MKDIR 成功 = 目录此前不存在 = 空目录：逐文件 exists/rename 预检全部免掉
    //（仅剩根目录冲突预检那一次 exists）。
    const { api, deps, invoke } = mount({ encoding: "latin-1" });
    await api.uploadFolderFiles([entry("dir/a.txt"), entry("b.txt")]);

    const existsCalls = invoke.mock.calls.filter(([method]) => method === "sftp/exists");
    expect(existsCalls.map(([, params]) => (params as { path: string }).path)).toEqual(["/srv/dir"]);
    expect(deps.uploadSource.mock.calls.map((call) => call[5])).toEqual([
      { duplicatePreCheckedAbsent: true, reserved: expect.any(Set) },
      { reserved: expect.any(Set) },
    ]);
    expect(deps.showNotice).toHaveBeenCalledWith('folderUpload.completed|{"count":2}');
  });

  it("skips existing files under the ask policy and reports the skip count", async () => {
    const { api, deps, invoke } = mount({ policy: "ask", encoding: "latin-1" });
    invoke.mockImplementation(async (method: string, params?: { path?: string }) => {
      // mkdir 失败模拟「目标目录早已存在」：其中的文件必须逐个探测。
      if (method === "sftp/createDirectory") throw new Error("already exists");
      if (method === "sftp/exists") return { exists: params?.path?.endsWith("a.txt") === true };
      return {};
    });
    await api.uploadFolderFiles([entry("dir/a.txt"), entry("dir/b.txt")]);

    expect(deps.uploadSource).toHaveBeenCalledTimes(1);
    expect(deps.uploadSource.mock.calls[0]![0]).toBe("b.txt");
    expect(deps.uploadSource.mock.calls[0]![5]).toEqual({ duplicatePreCheckedAbsent: true, reserved: expect.any(Set) });
    expect(deps.showNotice).toHaveBeenCalledWith(
      'folderUpload.completed|{"count":1}folderUpload.skippedNote|{"count":1}',
    );
  });

  it("does not treat a failing ask probe as absent (falls back to uploadSource resolution)", async () => {
    // W06 要求 4：预检失败（远端 stat 出错）不得当成「不存在」直接覆盖。
    const { api, deps, invoke } = mount({ policy: "ask", encoding: "latin-1" });
    invoke.mockImplementation(async (method: string, params?: { path?: string }) => {
      if (method === "sftp/createDirectory") throw new Error("already exists");
      // 只有文件路径的探测失败；根目录预检（/srv/dir）正常放行。
      if (method === "sftp/exists" && params?.path?.endsWith("a.txt")) throw new Error("stat failed");
      return {};
    });
    await api.uploadFolderFiles([entry("dir/a.txt")]);

    // 不跳过、不带 preCheckedAbsent（uploadSource 内部仍会二次解析）。
    expect(deps.uploadSource).toHaveBeenCalledTimes(1);
    expect(deps.uploadSource.mock.calls[0]![5]).toEqual({ reserved: expect.any(Set) });
    expect(deps.showNotice).toHaveBeenCalledWith('folderUpload.completed|{"count":1}');
  });

  it("forceAsk batches must ask for duplicates and fail closed on probe errors", async () => {
    // 拖拽入口：同名必问；用户放弃 → 计跳过（a.txt 放弃，b.txt 正常放行）。
    const { api, deps } = mount({ encoding: "latin-1" });
    deps.resolveUploadDuplicateName.mockImplementation(async (name: string) => ({ name, proceed: name !== "a.txt", prechecked: true }));
    await api.uploadFolderFiles([entry("dir/a.txt"), entry("dir/b.txt")], undefined, { forceAskDuplicates: true });
    expect(deps.uploadSource).toHaveBeenCalledTimes(1);
    expect(deps.uploadSource.mock.calls[0]![0]).toBe("b.txt");
    expect(deps.resolveUploadDuplicateName.mock.calls[0]![2]).toEqual({ forceAskDuplicates: true });

    // 预检失败 → 失败关闭：计失败并展示错误，不静默按原名覆盖。
    const failing = mount({ encoding: "latin-1" });
    failing.deps.resolveUploadDuplicateName.mockImplementation(async () => {
      throw new Error("stat failed");
    });
    await failing.api.uploadFolderFiles([entry("dir/a.txt")], undefined, { forceAskDuplicates: true });
    expect(failing.deps.uploadSource).not.toHaveBeenCalled();
    expect(failing.deps.showError).toHaveBeenCalledWith(expect.objectContaining({ message: "stat failed" }), "sftp");
    expect(failing.deps.showNotice).toHaveBeenCalledWith('folderUpload.completedWithFailures|{"count":1,"total":1}');
  });

  it("counts per-file failures without aborting the batch", async () => {
    const { api, deps } = mount({ encoding: "latin-1" });
    deps.uploadSource.mockImplementation(async (name: string) => {
      if (name === "a.txt") throw new Error("denied");
      return true;
    });
    await api.uploadFolderFiles([entry("dir/a.txt"), entry("dir/b.txt")]);
    expect(deps.showNotice).toHaveBeenCalledWith('folderUpload.completedWithFailures|{"count":1,"total":2}');
    // 单项失败只报一次错误（首个），批次不中止。
    expect(deps.showError).toHaveBeenCalledTimes(1);
    expect(deps.showError.mock.calls[0]![1]).toBe("sftp");
  });

  it("stops the whole batch as fatal when the session dies mid-upload", async () => {
    // 串行派发（limit=1）：a.txt 途中断连 → 致命 → b.txt 不再派发。
    const { api, deps, refs } = mount({ limit: 1, encoding: "latin-1" });
    deps.uploadSource.mockImplementation(async (name: string) => {
      if (name === "a.txt") {
        // 上传途中断连：会话消失。
        refs.session.value = undefined;
        throw new Error("connection lost");
      }
      return true;
    });
    await expect(api.uploadFolderFiles([entry("dir/a.txt"), entry("dir/b.txt")])).rejects.toThrow("connection lost");
    // b.txt 不再派发；错误原样上抛（入口 .catch(showError) 展示一次）。
    expect(deps.uploadSource).toHaveBeenCalledTimes(1);
    expect(deps.showNotice).not.toHaveBeenCalled();
  });

  it("switches mkdir and the exists probe to the sudo family", async () => {
    const { api, deps, invoke } = mount({ sudo: true, policy: "ask", encoding: "latin-1" });
    invoke.mockImplementation(async (method: string) => {
      // mkdir 失败（目录早已存在）才会走到逐文件 sudo/exists 探测。
      if (method === "sudo/mkdir") throw new Error("already exists");
      return {};
    });
    await api.uploadFolderFiles([entry("dir/a.txt")]);
    const methods = invoke.mock.calls.map(([method]) => method);
    expect(methods).toContain("sudo/mkdir");
    expect(methods).toContain("sudo/exists");
    expect(methods).not.toContain("sftp/createDirectory");
    expect(deps.uploadSource).toHaveBeenCalledTimes(1);
  });

  it("honours a custom base directory", async () => {
    const { api, deps } = mount({ encoding: "latin-1" });
    await api.uploadFolderFiles([entry("dir/a.txt")], "/tmp/drop");
    expect(deps.uploadSource.mock.calls[0]![4]).toBe("/tmp/drop/dir");
  });

  it("does nothing without a session or write permission", async () => {
    const noSession = mount({ hasSession: false });
    await noSession.api.uploadFolderFiles([entry("dir/a.txt")]);
    expect(noSession.deps.uploadSource).not.toHaveBeenCalled();

    const readOnly = mount({ canWrite: false });
    await readOnly.api.uploadFolderFiles([entry("dir/a.txt")]);
    expect(readOnly.deps.uploadSource).not.toHaveBeenCalled();
  });

  it("reports an empty plan after clearing the batch decision", async () => {
    const { api, deps } = mount();
    await api.uploadFolderFiles([]);
    expect(deps.resetBatchDecision).toHaveBeenCalledTimes(1);
    expect(deps.showNotice).toHaveBeenCalledWith("folderUpload.empty");
    expect(deps.uploadSource).not.toHaveBeenCalled();
  });
});

describe("useFolderUpload folder-root conflicts (W06)", () => {
  it("asks once per existing root and honours overwrite (recursive delete)", async () => {
    const { api, deps, invoke } = mount({ folderChoice: "overwrite" });
    invoke.mockImplementation(async (method: string, params?: { path?: string }) => {
      if (method === "sftp/exists") return { exists: (params?.path ?? "").endsWith("/photos") };
      if (method === "sftp/extract/probe") return { supported: true, tar: true, selfTest: true, enoughSpace: true };
      if (method === "sftp/extract") return { success: true, mode: "staged", entries: 1 };
      return {};
    });
    await api.uploadFolderFiles([entry("photos/a.txt"), entry("photos/b.txt")]);

    expect(deps.askFolderConflict).toHaveBeenCalledTimes(1);
    expect(deps.askFolderConflict.mock.calls[0]).toEqual(["photos", "/srv/photos"]);
    const deletes = invoke.mock.calls.filter(([method]) => method === "sftp/delete").map(([, params]) => params as { path?: string });
    expect(deletes).toContainEqual(expect.objectContaining({ path: "/srv/photos", recursive: true }));
    // 覆盖确认后整根照常上传：该顶层文件夹一条任务卡（displayName=根名）。
    expect(deps.uploadSource).toHaveBeenCalledTimes(1);
    expect(deps.uploadSource.mock.calls[0]![5]).toMatchObject({ displayName: "photos", displayFolder: true });
    // 根级已裁决：只有根预检那一次 exists，不再逐文件探测/询问。
    expect(invoke.mock.calls.filter(([method]) => method === "sftp/exists")).toHaveLength(1);
  });

  it("renames the root on the server and rewrites every member path", async () => {
    const { api, deps, invoke } = mount({ folderChoice: "rename", uniqueRoot: "photos (1)" });
    invoke.mockImplementation(async (method: string, params?: { path?: string; dir?: string }) => {
      if (method === "sftp/exists") return { exists: (params?.path ?? "").endsWith("/photos") };
      if (method === "sftp/rename-unique") return { name: "photos (1)" };
      if (method === "sftp/extract/probe") return { supported: true, tar: true, selfTest: true, enoughSpace: true };
      if (method === "sftp/extract") return { success: true, mode: "staged", entries: 1 };
      return {};
    });
    await api.uploadFolderFiles([entry("photos/a.txt")]);

    expect(invoke.mock.calls.find(([method]) => method === "sftp/rename-unique")![1]).toMatchObject({ dir: "/srv", name: "photos" });
    const call = deps.uploadSource.mock.calls[0]!;
    expect(call[4]).toBe("/srv");
    expect(call[5]).toMatchObject({ displayName: "photos (1)", displayFolder: true });
    // 归档成员路径已重写为新根：photos (1)/a.txt（从流式 tar 里读回验证）。
    const readChunk = call[2] as (offset: number, length: number) => Promise<Uint8Array>;
    const bytes = await readChunk(0, call[1] as number);
    expect(new TextDecoder().decode(bytes)).toContain("photos (1)/a.txt");
    expect(invoke.mock.calls.some(([method]) => method === "sftp/delete")).toBe(true); // 仅清理归档，不删旧目录
    expect(invoke.mock.calls.filter(([method, params]) => method === "sftp/delete" && (params as { path?: string }).path === "/srv/photos")).toHaveLength(0);
  });

  it("skips the whole root when the conflict is cancelled", async () => {
    const { api, deps, invoke } = mount({ folderChoice: undefined });
    invoke.mockImplementation(async (method: string, params?: { path?: string }) => {
      if (method === "sftp/exists") return { exists: (params?.path ?? "").endsWith("/photos") };
      return {};
    });
    await api.uploadFolderFiles([entry("photos/a.txt")]);
    expect(deps.askFolderConflict).toHaveBeenCalledTimes(1);
    expect(deps.uploadSource).not.toHaveBeenCalled();
    // 全部取消不能静默结束：给出跳过计数提示（评审 r1）。
    expect(deps.showNotice).toHaveBeenCalledWith('uploadBatch.skipped|{"count":1}');
  });

  it("fails closed on a failing root precheck instead of extracting over the unknown target", async () => {
    const { api, deps, invoke } = mount();
    invoke.mockImplementation(async (method: string, params?: { path?: string }) => {
      if (method === "sftp/exists") {
        if ((params?.path ?? "").endsWith("/photos")) throw new Error("stat failed");
        return { exists: false };
      }
      return {};
    });
    await api.uploadFolderFiles([entry("photos/a.txt")]);
    expect(deps.showError).toHaveBeenCalledWith(expect.objectContaining({ message: "stat failed" }), "sftp");
    expect(deps.uploadSource).not.toHaveBeenCalled();
  });

  it("creates one task per top-level folder without asking when roots are absent", async () => {
    const { api, deps, invoke } = mount();
    invoke.mockImplementation(async (method: string) => {
      if (method === "sftp/exists") return { exists: false };
      if (method === "sftp/extract/probe") return { supported: true, tar: true, selfTest: true, enoughSpace: true };
      if (method === "sftp/extract") return { success: true, mode: "staged", entries: 1 };
      return {};
    });
    await api.uploadFolderFiles([entry("alpha/a.txt"), entry("beta/b.txt")]);
    expect(deps.askFolderConflict).not.toHaveBeenCalled();
    expect(deps.uploadSource).toHaveBeenCalledTimes(2);
    expect(deps.uploadSource.mock.calls.map((call) => (call[5] as { displayName?: string }).displayName)).toEqual(["alpha", "beta"]);
  });
});

describe("useFolderUpload archive lane (per top-level folder)", () => {
  const manyEntries = (count: number, root = "folder") =>
    Array.from({ length: count }, (_, index) => entry(`${root}/f${String(index).padStart(3, "0")}.txt`));

  it("packs each large folder into its own tar task and shows the folder name on the card", async () => {
    const { api, deps, invoke } = mount();
    await api.uploadFolderFiles(manyEntries(ARCHIVE_COUNT));

    expect(deps.openTransferPanel).toHaveBeenCalledTimes(1);
    expect(deps.uploadSource).toHaveBeenCalledTimes(1);
    const [name, size, , , targetDir, uploadOptions] = deps.uploadSource.mock.calls[0]!;
    // 隐藏唯一归档名（归档只是载体）；任务卡 displayName=根名。
    expect(String(name)).toMatch(/^\.sshx-upload-folder-[a-z0-9-]+\.tar$/);
    expect(typeof size).toBe("number");
    expect(targetDir).toBe("/srv");
    expect(uploadOptions).toEqual({ duplicatePreCheckedAbsent: true, displayName: "folder", displayFolder: true });

    const probe = invoke.mock.calls.find(([method]) => method === "sftp/extract/probe");
    expect(probe![1]).toMatchObject({ sessionId: "sess-1", destinationPath: "/srv", sudo: false });
    expect((probe![1] as { archiveSize: number }).archiveSize).toBe(size);
    const extract = invoke.mock.calls.find(([method]) => method === "sftp/extract");
    expect(extract![1]).toMatchObject({ sessionId: "sess-1", archivePath: `/srv/${name}`, destinationPath: "/srv", overwrite: true, archiveSize: size });
    expect(String((extract![1] as { execId: string }).execId)).toMatch(/^extract-/);
    expect((extract![1] as { sudo?: boolean }).sudo).toBeUndefined();
    expect((extract as unknown[])[2]).toEqual({ timeoutMs: 12 * 60 * 60 * 1000 });
    const remove = invoke.mock.calls.find(([method]) => method === "sftp/delete");
    expect(remove![1]).toMatchObject({ path: `/srv/${name}` });
    expect(deps.showNotice).toHaveBeenCalledWith(
      `folderUpload.completed|{"count":${ARCHIVE_COUNT}}`,
    );
  });

  it("creates one task per top-level folder and keeps a failing folder from affecting the rest", async () => {
    const { api, deps, invoke } = mount();
    invoke.mockImplementation(async (method: string, params?: { archivePath?: string }) => {
      if (method === "sftp/extract/probe") return { supported: true, tar: true, selfTest: true, enoughSpace: true };
      if (method === "sftp/extract") {
        // 第一根解包失败；第二根成功。
        if (String(params?.archivePath).includes("aaa")) throw new Error("extract stalled");
        return { success: true, mode: "staged", entries: 1 };
      }
      return {};
    });
    await api.uploadFolderFiles([...manyEntries(ARCHIVE_COUNT / 2, "aaa"), ...manyEntries(ARCHIVE_COUNT / 2, "bbb")]);

    expect(deps.uploadSource).toHaveBeenCalledTimes(2);
    expect(deps.uploadSource.mock.calls.map((call) => (call[5] as { displayName?: string }).displayName)).toEqual(["aaa", "bbb"]);
    // 失败根展示一次错误；完成提示给出失败计数（其余根照常完成）。
    expect(deps.showError).toHaveBeenCalledTimes(1);
    expect(deps.showNotice).toHaveBeenCalledWith(`folderUpload.completedWithFailures|{"count":${ARCHIVE_COUNT / 2},"total":${ARCHIVE_COUNT}}`);
    expect(deps.loadDirectory).toHaveBeenCalledTimes(1);
  });

  it("routes bare files of a mixed batch through the per-file lane instead of the archive", async () => {
    const { api, deps, invoke } = mount();
    await api.uploadFolderFiles([...manyEntries(ARCHIVE_COUNT), entry("loose.txt")]);

    // 归档一条（photos 根）+ 裸文件逐文件一条；裸文件不在归档车道。
    expect(deps.uploadSource).toHaveBeenCalledTimes(2);
    const archiveCall = deps.uploadSource.mock.calls.find((call) => String(call[0]).startsWith(".sshx-upload-"));
    expect(archiveCall![5]).toMatchObject({ displayName: "folder", displayFolder: true });
    const bareCall = deps.uploadSource.mock.calls.find((call) => call[0] === "loose.txt");
    expect(bareCall![4]).toBe("/srv");
    expect(invoke.mock.calls.some(([method]) => method === "sftp/createDirectory")).toBe(false);
    expect(deps.showNotice).toHaveBeenCalledWith('folderUpload.completed|{"count":201}');
  });

  it("probes once before uploading and falls back to per-file upload when the server has no usable tar", async () => {
    const { api, deps, invoke } = mount();
    invoke.mockImplementation(async (method: string) => {
      if (method === "sftp/extract/probe") return { supported: false, tar: true, selfTest: false, reason: "self-test failed" };
      if (method === "sftp/exists") return { exists: false };
      return {};
    });
    await api.uploadFolderFiles(manyEntries(ARCHIVE_COUNT));
    // 不报错、不传归档、不解包；逐文件车道照常把每个文件传完。
    expect(deps.showError).not.toHaveBeenCalled();
    expect(deps.showNotice).toHaveBeenCalledWith("folderArchive.fallbackNoTar");
    expect(invoke.mock.calls.filter(([method]) => method === "sftp/extract/probe")).toHaveLength(1);
    expect(invoke.mock.calls.some(([method]) => method === "sftp/extract")).toBe(false);
    expect(deps.uploadSource).toHaveBeenCalledTimes(ARCHIVE_COUNT);
    expect(deps.uploadSource.mock.calls.every(([name]) => !String(name).startsWith(".sshx-upload-"))).toBe(true);
  });

  it("treats a failing probe (exec denied, old sidecar) as unsupported instead of erroring", async () => {
    const { api, deps, invoke } = mount();
    invoke.mockImplementation(async (method: string) => {
      if (method === "sftp/extract/probe") throw new Error("exec disabled");
      return method === "sftp/exists" ? { exists: false } : {};
    });
    await api.uploadFolderFiles(manyEntries(ARCHIVE_COUNT));
    expect(deps.showError).not.toHaveBeenCalled();
    expect(deps.showNotice).toHaveBeenCalledWith("folderArchive.fallbackProbe");
    expect(deps.uploadSource).toHaveBeenCalledTimes(ARCHIVE_COUNT);
  });

  it("probes through sudo on the sudo lane", async () => {
    const { api, invoke } = mount({ sudo: true });
    await api.uploadFolderFiles(manyEntries(ARCHIVE_COUNT));
    const probe = invoke.mock.calls.find(([method]) => method === "sftp/extract/probe");
    expect(probe![1]).toMatchObject({ sudo: true });
    const extract = invoke.mock.calls.find(([method]) => method === "sftp/extract");
    expect(extract![1]).toMatchObject({ sudo: true });
  });

  it("removes the staged archive and reports a cancel (not an error) when the user cancels extraction", async () => {
    const { api, deps, invoke } = mount();
    let extractExecId = "";
    invoke.mockImplementation(async (method: string, params?: { execId?: string }) => {
      if (method === "sftp/extract/probe") return { supported: true };
      if (method === "sftp/extract") {
        extractExecId = String(params?.execId);
        // 取消发生在解包期间：cancelExtractJob → ssh/exec/cancel，后端随后以「已取消」拒绝。
        await cancelExtractJob();
        throw new Error("extract cancelled");
      }
      return {};
    });
    await api.uploadFolderFiles(manyEntries(ARCHIVE_COUNT));
    const cancel = invoke.mock.calls.find(([method]) => method === "ssh/exec/cancel");
    expect(cancel![1]).toEqual({ execId: extractExecId });
    const remove = invoke.mock.calls.find(([method]) => method === "sftp/delete");
    expect(String(remove![1]?.path)).toMatch(/^\/srv\/\.sshx-upload-folder-[a-z0-9-]+\.tar$/);
    expect(deps.showError).not.toHaveBeenCalled();
    expect(deps.showNotice).toHaveBeenCalledWith("folderArchive.cancelled");
    expect(deps.loadDirectory).not.toHaveBeenCalled();
    expect(extractProgress.value).toBeUndefined();
  });

  it("keeps the archive and surfaces the error when extraction fails or stalls", async () => {
    const { api, deps, invoke } = mount();
    invoke.mockImplementation(async (method: string) => {
      if (method === "sftp/extract/probe") return { supported: true };
      if (method === "sftp/extract") throw new Error("extract stalled: no progress for 121s. The archive is kept");
      return {};
    });
    await api.uploadFolderFiles(manyEntries(ARCHIVE_COUNT));
    // 失败根的归档保留（可重试/手工解包）。
    expect(invoke.mock.calls.some(([method]) => method === "sftp/delete")).toBe(false);
    expect(deps.showError).toHaveBeenCalledTimes(1);
    expect(deps.showNotice).toHaveBeenCalledWith(`folderUpload.completedWithFailures|{"count":${ARCHIVE_COUNT},"total":${ARCHIVE_COUNT}}`);
    expect(extractProgress.value).toBeUndefined();
  });

  it("falls back to the per-file lane for latin-1 name encoding", async () => {
    const { api, deps, invoke } = mount({ encoding: "latin-1" });
    await api.uploadFolderFiles(manyEntries(ARCHIVE_COUNT));
    expect(deps.uploadSource).toHaveBeenCalledTimes(ARCHIVE_COUNT);
    expect(invoke.mock.calls.some(([method]) => method === "sftp/extract")).toBe(false);
    expect(deps.showNotice).toHaveBeenCalledWith(`folderUpload.completed|{"count":${ARCHIVE_COUNT}}`);
  });

  it("gives each small folder its own task and keeps loose files on the per-file lane (manual flow)", async () => {
    // 同时拖入 2 个小文件夹 + 若干散文件：每个文件夹一条任务卡（displayName=
    // 根名），散文件各自一条（走逐文件车道，不进归档）。
    const { api, deps, invoke } = mount();
    await api.uploadFolderFiles([
      entry("docs/readme.md"),
      entry("photos/a.png"),
      entry("notes.txt"),
      entry("todo.txt"),
    ]);

    expect(deps.uploadSource).toHaveBeenCalledTimes(4);
    const tasks = deps.uploadSource.mock.calls.map(([name, , , , targetDir, uploadOptions]) => ({
      name: String(name),
      targetDir,
      displayName: (uploadOptions as { displayName?: string } | undefined)?.displayName,
      archive: String(name).startsWith(".sshx-upload-"),
    }));
    expect(tasks.filter((task) => task.archive).map((task) => task.displayName).sort()).toEqual(["docs", "photos"]);
    expect(tasks.filter((task) => !task.archive).map((task) => task.name).sort()).toEqual(["notes.txt", "todo.txt"]);
    // 两条归档各一次解包；裸文件不建目录、不探测文件名重复（rename 策略）。
    expect(invoke.mock.calls.filter(([method]) => method === "sftp/extract")).toHaveLength(2);
    expect(invoke.mock.calls.filter(([method]) => method === "sftp/createDirectory")).toHaveLength(0);
    expect(deps.showNotice).toHaveBeenCalledWith('folderUpload.completed|{"count":4}');
  });

  it("falls back to per-file upload when the server has no space for the archive", async () => {
    const { api, deps, invoke } = mount();
    invoke.mockImplementation(async (method: string) => {
      if (method === "sftp/extract/probe") return { supported: false, enoughSpace: false };
      if (method === "sftp/exists") return { exists: false };
      return {};
    });
    await api.uploadFolderFiles(manyEntries(1));
    expect(deps.showError).not.toHaveBeenCalled();
    expect(deps.showNotice).toHaveBeenCalledWith("folderArchive.fallbackNoSpace");
    expect(invoke.mock.calls.some(([method]) => method === "sftp/extract")).toBe(false);
    expect(deps.uploadSource).toHaveBeenCalledTimes(1);
  });

  it("falls back to per-file upload when the archive exceeds the 16 GiB limit", async () => {
    const { api, deps, invoke } = mount();
    await api.uploadFolderFiles([entry("big/huge.bin", 17 * 1024 * 1024 * 1024)]);
    expect(deps.showError).not.toHaveBeenCalled();
    expect(deps.showNotice).toHaveBeenCalledWith("folderArchive.tooLarge");
    expect(invoke.mock.calls.some(([method]) => method === "sftp/extract/probe")).toBe(false);
    expect(invoke.mock.calls.some(([method]) => method === "sftp/extract")).toBe(false);
    expect(deps.uploadSource).toHaveBeenCalledTimes(1);
  });

  it("removes the archive and reports cancellation when the upload stage is cancelled", async () => {
    const { api, deps, invoke } = mount();
    deps.uploadSource.mockRejectedValueOnce(Object.assign(new Error("cancelled by user"), { code: "transfer-cancelled" }));
    await api.uploadFolderFiles(manyEntries(2));
    const remove = invoke.mock.calls.find(([method]) => method === "sftp/delete");
    expect(String(remove![1]?.path)).toMatch(/^\/srv\/\.sshx-upload-folder-[a-z0-9-]+\.tar$/);
    expect(invoke.mock.calls.some(([method]) => method === "sftp/extract")).toBe(false);
    expect(deps.showError).not.toHaveBeenCalled();
    expect(deps.showNotice).toHaveBeenCalledWith("transferStatus.cancelled");
    expect(api.folderUploadProgress.value).toBeUndefined();
  });

  it("treats a real sidecar session-closed error during archive upload as fatal and stops the batch", async () => {
    const { api, deps } = mount();
    deps.uploadSource.mockImplementation(async () => {
      throw new Error("Transfer was aborted because the session closed");
    });
    await expect(api.uploadFolderFiles([entry("alpha/a.txt"), entry("beta/b.txt")])).rejects.toThrow("Transfer was aborted because the session closed");
    expect(deps.uploadSource).toHaveBeenCalledTimes(1);
    expect(deps.showNotice).not.toHaveBeenCalled();
    expect(api.folderUploadProgress.value).toBeUndefined();
  });

  it("stops remaining roots when archive upload returns false after session loss", async () => {
    const { api, deps, refs } = mount();
    deps.uploadSource.mockImplementation(async () => {
      refs.session.value = undefined;
      return false;
    });
    await expect(api.uploadFolderFiles([entry("alpha/a.txt"), entry("beta/b.txt")])).rejects.toThrow("uploadBatch.sessionLost");
    expect(deps.uploadSource).toHaveBeenCalledTimes(1);
    expect(api.folderUploadProgress.value).toBeUndefined();
  });
});

describe("useFolderUpload fatal cleanup with concurrent workers (r1 #5)", () => {
  it("waits for in-flight workers and never resurrects cleared progress after fatal", async () => {
    const { api, deps, refs } = mount({ limit: 2, encoding: "latin-1" });
    let resolveB!: (ok: boolean) => void;
    const bDone = new Promise<boolean>((resolve) => { resolveB = resolve; });
    deps.uploadSource.mockImplementation(async (name: string) => {
      if (name === "a.txt") {
        // connected 变 false 但 session 对象仍在（断连未清空）：致命。
        refs.connected.value = false;
        throw new Error("SSH session was not found or expired");
      }
      return bDone;
    });
    const pending = api.uploadFolderFiles([entry("dir/a.txt"), entry("dir/b.txt")]);
    await vi.waitFor(() => expect(deps.uploadSource).toHaveBeenCalledTimes(2));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(api.folderUploadProgress.value).toBeUndefined();
    resolveB(true);
    await expect(pending).rejects.toThrow("SSH session was not found or expired");
    // 在途 b.txt 结算后也不得把已清空的进度写回陈旧卡。
    expect(api.folderUploadProgress.value).toBeUndefined();
    expect(deps.showNotice).not.toHaveBeenCalled();
  });
});
