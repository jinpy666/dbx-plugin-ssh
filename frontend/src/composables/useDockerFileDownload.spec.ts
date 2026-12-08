// @vitest-environment happy-dom
// 容器文件分块下载：循环 offset、eof 收口、host.saveFile 字节拼接与错误落点。
import { afterEach, describe, expect, it, vi } from "vitest";
import { useDockerFileDownload } from "./useDockerFileDownload";
import type { DockerFileEntry } from "../lib/dockerFiles";

const entry: DockerFileEntry = {
  name: "app.log",
  path: "/var/log/app.log",
  kind: "file",
  size: 6,
};

function chunk(offset: number, text: string, eof: boolean) {
  return {
    path: entry.path,
    offset,
    nextOffset: offset + text.length,
    size: 6,
    dataBase64: btoa(text),
    eof,
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("useDockerFileDownload", () => {
  it("downloads every chunk and hands the merged bytes to host.saveFile", async () => {
    const invoke = vi.fn(async (_method: string, params?: Record<string, unknown>) => {
      const offset = Number(params?.offset ?? 0);
      return offset === 0 ? chunk(0, "abcd", false) : chunk(4, "ef", true);
    });
    const saveFile = vi.fn(async () => ({ path: "/tmp/app.log" }));
    vi.stubGlobal("dbxPlugin", { invoke, saveFile });
    const api = useDockerFileDownload({
      containerId: () => "0123456789ab",
      params: () => ({ target: "local" }),
      invoke,
    });
    expect(await api.download(entry)).toBe(true);
    expect(invoke).toHaveBeenCalledTimes(2);
    expect(invoke.mock.calls[1]?.[1]).toMatchObject({ offset: 4, maxBytes: 4 * 1024 * 1024 });
    expect(saveFile).toHaveBeenCalledTimes(1);
    const [, bytes] = saveFile.mock.calls[0] as unknown as [unknown, Uint8Array];
    expect(new TextDecoder().decode(bytes)).toBe("abcdef");
    expect(api.downloadedBytes.value).toBe(6);
    expect(api.totalBytes.value).toBe(6);
    expect(api.error.value).toBe("");
  });

  it("streams chunks into host.fileTransfer without buffering the whole file", async () => {
    const invoke = vi.fn(async (_method: string, params?: Record<string, unknown>) => {
      const offset = Number(params?.offset ?? 0);
      return offset === 0 ? chunk(0, "abcd", false) : chunk(4, "ef", true);
    });
    const writes: Array<{ offset: number; text: string }> = [];
    const fileTransfer = {
      beginSave: vi.fn(async () => ({ handleId: "h1", chunkBytes: 4 })),
      write: vi.fn(async (_handleId: string, offset: number, data: Uint8Array) => {
        writes.push({ offset, text: new TextDecoder().decode(data) });
        return { written: data.byteLength, nextOffset: offset + data.byteLength };
      }),
      finish: vi.fn(async () => undefined),
      cancel: vi.fn(async () => undefined),
    };
    vi.stubGlobal("dbxPlugin", { invoke, fileTransfer });
    const api = useDockerFileDownload({
      containerId: () => "0123456789ab",
      params: () => ({ target: "local" }),
      invoke,
    });
    expect(await api.download(entry)).toBe(true);
    expect(writes).toEqual([
      { offset: 0, text: "abcd" },
      { offset: 4, text: "ef" },
    ]);
    expect(fileTransfer.finish).toHaveBeenCalledWith("h1");
  });

  it("stops on a chunk with no progress instead of looping forever", async () => {
    const invoke = vi.fn(async () => chunk(0, "", false));
    const saveFile = vi.fn(async () => ({ path: "/tmp/x" }));
    vi.stubGlobal("dbxPlugin", { invoke, saveFile });
    const api = useDockerFileDownload({
      containerId: () => "0123456789ab",
      params: () => ({ target: "local" }),
      invoke,
    });
    expect(await api.download(entry)).toBe(false);
    expect(api.error.value).toContain("no progress");
  });

  it("reports offset mismatches and invocation errors", async () => {
    const mismatched = vi.fn(async () => chunk(2, "ab", true));
    vi.stubGlobal("dbxPlugin", { invoke: mismatched, saveFile: vi.fn() });
    const api = useDockerFileDownload({
      containerId: () => "0123456789ab",
      params: () => ({ target: "local" }),
      invoke: mismatched,
    });
    expect(await api.download(entry)).toBe(false);
    expect(api.error.value).toContain("offset mismatch");

    const failing = vi.fn(async () => {
      throw new Error("daemon denied");
    });
    const api2 = useDockerFileDownload({
      containerId: () => "0123456789ab",
      params: () => ({ target: "local" }),
      invoke: failing,
    });
    expect(await api2.download(entry)).toBe(false);
    expect(api2.error.value).toContain("daemon denied");
  });
});
