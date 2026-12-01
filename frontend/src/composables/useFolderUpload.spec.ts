// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ref } from "vue";
import { flushPromises } from "@vue/test-utils";
import { useFolderUpload } from "./useFolderUpload";
import { FOLDER_ARCHIVE_THRESHOLD } from "../lib/folderArchive";
import { cancelExtractJob, extractProgress, resetExtractJobForTest } from "./useExtractJob";

// 文件夹上传（issue #78，自 useUploadChain 纯搬移）：选目录能力探测、
// 计划 → 逐目录 ensure → 逐文件并发上传，以及超阈值整包 tar 车道
// （逐文件并发上限、ask 降级、sudo 车道、latin-1 回退）。

type Entry = { name: string; relativePath: string; size: number; readChunk: (offset: number, length: number) => Promise<Uint8Array> };

function entry(relativePath: string, size = 3): Entry {
  return {
    name: relativePath.split("/").pop() ?? relativePath,
    relativePath,
    size,
    readChunk: async () => new Uint8Array(size),
  };
}

function mount(options: { policy?: "rename" | "ask" | "overwrite"; sudo?: boolean; encoding?: string; connected?: boolean; canWrite?: boolean; hasSession?: boolean } = {}) {
  const session = ref<{ sessionId?: string } | undefined>(options.hasSession === false ? undefined : { sessionId: "sess-1" });
  const connected = ref(options.connected ?? true);
  const canWrite = ref(options.canWrite ?? true);
  const currentPath = ref("/srv");
  const sftpNameEncodingState = ref(options.encoding ?? "auto");
  const invoke = vi.fn(async (method: string, params?: { path?: string; execId?: string }): Promise<unknown> => {
    if (method === "sftp/exists" || method === "sudo/exists") return { exists: false };
    if (method === "sftp/extract/probe") return { supported: true, tar: true, selfTest: true, enoughSpace: true };
    if (method === "sftp/extract") return { success: true, mode: "staged", entries: 1 };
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
    batchTransferLimit: () => 4,
    loadTransferDuplicatePolicy: () => options.policy ?? "rename",
    uploadSource: vi.fn(async (_name: string, _size: number, _read: unknown, _resume?: unknown, _targetDir?: string, _opts?: unknown) => true),
    resolveUploadDuplicateName: vi.fn(async (name: string) => ({ name, proceed: true })),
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
    expect(deps.uploadSource.mock.calls[0]![4]).toBe("/srv/dir");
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
    const { api, deps, invoke } = mount();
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
    // MKDIR 成功 = 目录此前不存在 = 空目录：逐文件 exists/rename 预检全部免掉。
    const { api, deps, invoke } = mount();
    await api.uploadFolderFiles([entry("dir/a.txt"), entry("b.txt")]);

    expect(invoke.mock.calls.some(([method]) => method === "sftp/exists")).toBe(false);
    expect(deps.uploadSource.mock.calls.map((call) => call[5])).toEqual([
      { duplicatePreCheckedAbsent: true },
      undefined,
    ]);
    expect(deps.showNotice).toHaveBeenCalledWith('folderUpload.completed|{"count":2}');
  });

  it("skips existing files under the ask policy and reports the skip count", async () => {
    const { api, deps, invoke } = mount({ policy: "ask" });
    invoke.mockImplementation(async (method: string, params?: { path?: string }) => {
      // mkdir 失败模拟「目标目录早已存在」：其中的文件必须逐个探测。
      if (method === "sftp/createDirectory") throw new Error("already exists");
      if (method === "sftp/exists") return { exists: params?.path?.endsWith("a.txt") === true };
      return {};
    });
    await api.uploadFolderFiles([entry("dir/a.txt"), entry("dir/b.txt")]);

    expect(deps.uploadSource).toHaveBeenCalledTimes(1);
    expect(deps.uploadSource.mock.calls[0]![0]).toBe("b.txt");
    expect(deps.uploadSource.mock.calls[0]![5]).toEqual({ duplicatePreCheckedAbsent: true });
    expect(deps.showNotice).toHaveBeenCalledWith(
      'folderUpload.completed|{"count":1}folderUpload.skippedNote|{"count":1}',
    );
  });

  it("counts per-file failures without aborting the batch", async () => {
    const { api, deps } = mount();
    deps.uploadSource.mockImplementation(async (name: string) => {
      if (name === "a.txt") throw new Error("denied");
      return true;
    });
    await api.uploadFolderFiles([entry("dir/a.txt"), entry("dir/b.txt")]);
    expect(deps.showNotice).toHaveBeenCalledWith('folderUpload.completedWithFailures|{"count":1,"total":2}');
    expect(deps.showError).not.toHaveBeenCalled();
  });

  it("switches mkdir and the exists probe to the sudo family", async () => {
    const { api, deps, invoke } = mount({ sudo: true, policy: "ask" });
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
    const { api, deps } = mount();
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

describe("useFolderUpload archive lane", () => {
  const manyEntries = (count: number) =>
    Array.from({ length: count }, (_, index) => entry(`folder/f${String(index).padStart(3, "0")}.txt`));

  it("packs large folders into one tar, extracts remotely, and removes the archive", async () => {
    const { api, deps, invoke } = mount();
    deps.resolveUploadDuplicateName.mockResolvedValue({ name: "folder.tar", proceed: true });
    await api.uploadFolderFiles(manyEntries(FOLDER_ARCHIVE_THRESHOLD));

    expect(deps.openTransferPanel).toHaveBeenCalledTimes(1);
    expect(deps.uploadSource).toHaveBeenCalledTimes(1);
    const [name, size, , , targetDir, uploadOptions] = deps.uploadSource.mock.calls[0]!;
    expect(name).toBe("folder.tar");
    expect(typeof size).toBe("number");
    expect(targetDir).toBe("/srv");
    expect(uploadOptions).toEqual({ duplicatePreCheckedAbsent: true });

    const probe = invoke.mock.calls.find(([method]) => method === "sftp/extract/probe");
    expect(probe![1]).toMatchObject({ sessionId: "sess-1", destinationPath: "/srv", sudo: false });
    expect((probe![1] as { archiveSize: number }).archiveSize).toBe(size);
    const extract = invoke.mock.calls.find(([method]) => method === "sftp/extract");
    expect(extract![1]).toMatchObject({ sessionId: "sess-1", archivePath: "/srv/folder.tar", destinationPath: "/srv", overwrite: true, archiveSize: size });
    // 取消句柄 + 进度对号用的 execId；超时判据在后端（无进展），宿主调用超时只是长兜底。
    expect(String((extract![1] as { execId: string }).execId)).toMatch(/^extract-/);
    expect((extract![1] as { sudo?: boolean }).sudo).toBeUndefined();
    expect((extract as unknown[])[2]).toEqual({ timeoutMs: 12 * 60 * 60 * 1000 });
    const remove = invoke.mock.calls.find(([method]) => method === "sftp/delete");
    expect(remove![1]).toMatchObject({ path: "/srv/folder.tar" });
    expect(deps.showNotice).toHaveBeenCalledWith(
      `folderArchive.completed|{"count":${FOLDER_ARCHIVE_THRESHOLD},"name":"folder.tar"}`,
    );
  });

  it("aborts the archive lane when the duplicate policy rejects the name", async () => {
    const { api, deps, invoke } = mount();
    deps.resolveUploadDuplicateName.mockResolvedValue({ name: "folder.tar", proceed: false });
    await api.uploadFolderFiles(manyEntries(FOLDER_ARCHIVE_THRESHOLD));
    expect(deps.uploadSource).not.toHaveBeenCalled();
    expect(invoke.mock.calls.some(([method]) => method === "sftp/extract")).toBe(false);
    expect(deps.loadDirectory).not.toHaveBeenCalled();
  });

  it("probes before uploading and falls back to per-file upload when the server has no usable tar", async () => {
    const { api, deps, invoke } = mount();
    invoke.mockImplementation(async (method: string) => {
      if (method === "sftp/extract/probe") return { supported: false, tar: true, selfTest: false, reason: "self-test failed" };
      if (method === "sftp/exists") return { exists: false };
      return {};
    });
    await api.uploadFolderFiles(manyEntries(FOLDER_ARCHIVE_THRESHOLD));
    // 不报错、不传归档、不解包；逐文件车道照常把每个文件传完。
    expect(deps.showError).not.toHaveBeenCalled();
    expect(deps.showNotice).toHaveBeenCalledWith("folderArchive.fallbackNoTar");
    expect(invoke.mock.calls.some(([method]) => method === "sftp/extract")).toBe(false);
    expect(deps.uploadSource).toHaveBeenCalledTimes(FOLDER_ARCHIVE_THRESHOLD);
    expect(deps.uploadSource.mock.calls.every(([name]) => name !== "folder.tar")).toBe(true);
  });

  it("falls back when the target filesystem cannot hold archive plus contents", async () => {
    const { api, deps, invoke } = mount();
    invoke.mockImplementation(async (method: string) => {
      if (method === "sftp/extract/probe") return { supported: false, tar: true, selfTest: true, enoughSpace: false };
      return method === "sftp/exists" ? { exists: false } : {};
    });
    await api.uploadFolderFiles(manyEntries(FOLDER_ARCHIVE_THRESHOLD));
    expect(deps.showNotice).toHaveBeenCalledWith("folderArchive.fallbackNoSpace");
    expect(deps.uploadSource).toHaveBeenCalledTimes(FOLDER_ARCHIVE_THRESHOLD);
  });

  it("treats a failing probe (exec denied, old sidecar) as unsupported instead of erroring", async () => {
    const { api, deps, invoke } = mount();
    invoke.mockImplementation(async (method: string) => {
      if (method === "sftp/extract/probe") throw new Error("exec disabled");
      return method === "sftp/exists" ? { exists: false } : {};
    });
    await api.uploadFolderFiles(manyEntries(FOLDER_ARCHIVE_THRESHOLD));
    expect(deps.showError).not.toHaveBeenCalled();
    expect(deps.showNotice).toHaveBeenCalledWith("folderArchive.fallbackProbe");
    expect(deps.uploadSource).toHaveBeenCalledTimes(FOLDER_ARCHIVE_THRESHOLD);
  });

  it("probes through sudo on the sudo lane", async () => {
    const { api, invoke } = mount({ sudo: true });
    await api.uploadFolderFiles(manyEntries(FOLDER_ARCHIVE_THRESHOLD));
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
    await api.uploadFolderFiles(manyEntries(FOLDER_ARCHIVE_THRESHOLD));
    const cancel = invoke.mock.calls.find(([method]) => method === "ssh/exec/cancel");
    expect(cancel![1]).toEqual({ execId: extractExecId });
    expect(invoke.mock.calls.find(([method]) => method === "sftp/delete")![1]).toMatchObject({ path: "/srv/folder.tar" });
    expect(deps.showError).not.toHaveBeenCalled();
    expect(deps.showNotice).toHaveBeenCalledWith("folderArchive.cancelled");
    expect(deps.loadDirectory).toHaveBeenCalled();
    expect(extractProgress.value).toBeUndefined();
  });

  it("keeps the archive and surfaces the error when extraction fails or stalls", async () => {
    const { api, deps, invoke } = mount();
    invoke.mockImplementation(async (method: string) => {
      if (method === "sftp/extract/probe") return { supported: true };
      if (method === "sftp/extract") throw new Error("extract stalled: no progress for 121s. The archive is kept at /srv/folder.tar");
      return {};
    });
    await api.uploadFolderFiles(manyEntries(FOLDER_ARCHIVE_THRESHOLD));
    expect(invoke.mock.calls.some(([method]) => method === "sftp/delete")).toBe(false);
    expect(deps.showError).toHaveBeenCalledTimes(1);
    expect(deps.showNotice).not.toHaveBeenCalledWith("folderArchive.cancelled");
    expect(extractProgress.value).toBeUndefined();
  });

  it("falls back to the per-file lane for latin-1 name encoding", async () => {
    const { api, deps, invoke } = mount({ encoding: "latin-1" });
    await api.uploadFolderFiles(manyEntries(FOLDER_ARCHIVE_THRESHOLD));
    expect(deps.uploadSource).toHaveBeenCalledTimes(FOLDER_ARCHIVE_THRESHOLD);
    expect(invoke.mock.calls.some(([method]) => method === "sftp/extract")).toBe(false);
    expect(deps.showNotice).toHaveBeenCalledWith(`folderUpload.completed|{"count":${FOLDER_ARCHIVE_THRESHOLD}}`);
  });
});
