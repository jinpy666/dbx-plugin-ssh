// 容器文件分块下载：按 4 MiB 调 `docker/files/download`，拼接后交给
// host.saveFile / host.fileTransfer / 顶层浏览器下载。只读 RPC，不写容器。
import { ref } from "vue";
import { decodeBase64Bytes, type DockerFileEntry } from "../lib/dockerFiles";

type Invoke = (
  method: string,
  params?: Record<string, unknown>,
  options?: { timeoutMs?: number },
) => Promise<unknown>;

export interface DockerFileDownloadOptions {
  containerId: () => string;
  params: () => Record<string, unknown>;
  invoke?: Invoke;
}

const CHUNK_BYTES = 4 * 1024 * 1024;
const HOST_SAVE_MAX_BYTES = 512 * 1024 * 1024;

interface DownloadChunk {
  offset: number;
  nextOffset: number;
  size: number;
  dataBase64: string;
  eof: boolean;
}

function normalizeChunk(value: unknown): DownloadChunk | null {
  if (value === null || typeof value !== "object") return null;
  const record = value as Record<string, unknown>;
  const dataBase64 = typeof record.dataBase64 === "string" ? record.dataBase64 : "";
  const offset = typeof record.offset === "number" ? record.offset : Number.NaN;
  const nextOffset = typeof record.nextOffset === "number" ? record.nextOffset : Number.NaN;
  const size = typeof record.size === "number" ? record.size : Number.NaN;
  if (!Number.isFinite(offset) || !Number.isFinite(nextOffset) || !Number.isFinite(size)) {
    return null;
  }
  return {
    offset,
    nextOffset,
    size,
    dataBase64,
    eof: record.eof === true,
  };
}

function merge(chunks: readonly Uint8Array[], total: number): Uint8Array {
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return merged;
}

async function saveChunks(name: string, chunks: readonly Uint8Array[], total: number): Promise<void> {
  if (window.dbxPlugin.saveFile) {
    if (total > HOST_SAVE_MAX_BYTES) {
      throw new Error("File is too large for the host save bridge");
    }
    const saved = await window.dbxPlugin.saveFile(
      { fileName: name, contentType: "application/octet-stream" },
      merge(chunks, total),
    );
    if (!saved) throw new Error("Save cancelled");
    return;
  }
  if (window.self !== window.top) {
    throw new Error("Browser download is unavailable in the sandboxed workbench");
  }
  const merged = merge(chunks, total);
  const blob = new Blob([merged.buffer as ArrayBuffer], { type: "application/octet-stream" });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = name;
  anchor.style.display = "none";
  document.body.appendChild(anchor);
  try {
    anchor.click();
  } finally {
    anchor.remove();
    URL.revokeObjectURL(url);
  }
}

export function useDockerFileDownload(options: DockerFileDownloadOptions) {
  const invoke: Invoke =
    options.invoke ??
    ((method, params, invokeOptions) => window.dbxPlugin.invoke(method, params, invokeOptions));

  const busy = ref(false);
  const error = ref("");
  const downloadedBytes = ref(0);
  const totalBytes = ref(0);

  async function download(entry: DockerFileEntry): Promise<boolean> {
    if (entry.kind !== "file") return false;
    busy.value = true;
    error.value = "";
    downloadedBytes.value = 0;
    totalBytes.value = entry.size;
    const transfer = window.dbxPlugin.fileTransfer;
    const chunks: Uint8Array[] = [];
    let sink: Awaited<ReturnType<NonNullable<typeof transfer>["beginSave"]>> | null = null;
    let sinkOffset = 0;
    try {
      if (!transfer && !window.dbxPlugin.saveFile && entry.size > HOST_SAVE_MAX_BYTES) {
        throw new Error("File is too large for the available save channel");
      }
      if (transfer) {
        sink = await transfer.beginSave({
          name: entry.name,
          contentType: "application/octet-stream",
          size: entry.size,
        });
      }
      let offset = 0;
      let total = entry.size;
      for (;;) {
        const raw = await invoke(
          "docker/files/download",
          {
            ...options.params(),
            containerId: options.containerId(),
            path: entry.path,
            offset,
            maxBytes: CHUNK_BYTES,
          },
          { timeoutMs: 90_000 },
        );
        const chunk = normalizeChunk(raw);
        if (!chunk) throw new Error("Invalid docker/files/download payload");
        if (chunk.offset !== offset) throw new Error("Download offset mismatch");
        total = chunk.size;
        const bytes = decodeBase64Bytes(chunk.dataBase64);
        if (sink) {
          const written = await transfer!.write(sink.handleId, sinkOffset, bytes);
          sinkOffset = written.nextOffset;
        } else {
          chunks.push(bytes);
        }
        downloadedBytes.value = chunk.nextOffset;
        totalBytes.value = total;
        if (chunk.eof) break;
        if (chunk.nextOffset <= offset) throw new Error("Download made no progress");
        offset = chunk.nextOffset;
      }
      if (sink) await transfer!.finish(sink.handleId);
      else await saveChunks(entry.name, chunks, total);
      return true;
    } catch (cause) {
      if (sink) {
        try {
          await transfer!.cancel(sink.handleId);
        } catch {
          // best-effort cleanup; the original error wins
        }
      }
      error.value = cause instanceof Error ? cause.message : String(cause);
      return false;
    } finally {
      busy.value = false;
    }
  }

  return { busy, error, downloadedBytes, totalBytes, download };
}
