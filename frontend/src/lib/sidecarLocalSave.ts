/**
 * Sidecar 本机落盘助手（issue #361）：小文件单次 `local/saveFile`，大文件
 * 自动切分块协议 `local/save/{start,chunk,finish,cancel}`，绕开宿主插件桥
 * params JSON 2 MiB 的请求上限（单次 base64 超过 ~1.5 MiB 原始字节即撞线；
 * 宿主桥对插件所有 invoke 生效，见 pluginHostBridge `enforcePayloadLimit`）。
 *
 * 同时内置栈安全的分片 base64 编码，不依赖宿主桥或测试替身的 `encodeBase64`
 * 实现（避免 `String.fromCharCode(...bytes)` 在大数组上抛栈溢出）。
 */

/** 单次 `local/saveFile` 原始字节阈值。上限受宿主插件桥的 params JSON
 * 2 MiB 约束（pluginHostBridge `enforcePayloadLimit` 对所有 invoke 生效，
 * 与 SDK 侧 8 MiB 帧上限是两道门）：1 MiB 原始 ≈ 1.33 MiB base64，留足
 * 余量。 */
export const SIDECAR_SINGLE_SHOT_MAX_BYTES = 1024 * 1024;

/** 分块写入每片原始字节上限：同样按宿主桥 2 MiB params 预算取 1 MiB
 * （1 MiB 原始 ≈ 1.33 MiB base64 JSON；此前 2 MiB 一片 base64 后 2.67 MB，
 * 实机宿主桥上第一片即报 "Plugin bridge request is too large"，issue #361）。
 * 后端 `local/save/chunk` 校验上限为 4 MiB，不构成约束。 */
export const SIDECAR_SAVE_CHUNK_BYTES = 1024 * 1024;

const BASE64_CHAR_SLICE = 8192;

/** 栈安全的 Uint8Array → Base64 编码：每 8 KiB 拼一次字符串，避免 `.apply`/`...` 爆栈。 */
export function encodeBytesBase64(bytes: Uint8Array, fallback?: (value: Uint8Array) => string): string {
  if (typeof btoa !== "function") {
    if (fallback) return fallback(bytes);
    throw new Error("Base64 encoder is unavailable");
  }
  let binary = "";
  for (let offset = 0; offset < bytes.byteLength; offset += BASE64_CHAR_SLICE) {
    const slice = bytes.subarray(offset, Math.min(offset + BASE64_CHAR_SLICE, bytes.byteLength));
    binary += String.fromCharCode(...slice);
  }
  return btoa(binary);
}

/**
 * 把任意粒度的字节块流重打包为不超过 `maxBytes` 的连续切片：
 * - 零拷贝快路径：单片正好 ≤ maxBytes 且凑满时直接产出；
 * - 不必在内存里先合并整份文件（11 MiB/100 MiB 日志只占一份 2 MiB 暂存页）。
 */
export function* sliceChunksToMaxBytes(chunks: readonly Uint8Array[], maxBytes: number): Generator<Uint8Array> {
  if (maxBytes <= 0) throw new RangeError("maxBytes must be positive");
  let pending: Uint8Array[] = [];
  let pendingBytes = 0;

  const flushPending = (): Uint8Array | null => {
    if (!pendingBytes) return null;
    if (pending.length === 1) {
      const only = pending[0];
      pending = [];
      pendingBytes = 0;
      return only;
    }
    const merged = new Uint8Array(pendingBytes);
    let offset = 0;
    for (const part of pending) {
      merged.set(part, offset);
      offset += part.byteLength;
    }
    pending = [];
    pendingBytes = 0;
    return merged;
  };

  for (const chunk of chunks) {
    let cursor = 0;
    while (cursor < chunk.byteLength) {
      const remaining = chunk.byteLength - cursor;
      const room = maxBytes - pendingBytes;
      if (remaining < room) {
        pending.push(cursor === 0 ? chunk : chunk.subarray(cursor));
        pendingBytes += remaining;
        break;
      }
      const take = room;
      const piece = cursor === 0 && take === chunk.byteLength ? chunk : chunk.subarray(cursor, cursor + take);
      pending.push(piece);
      pendingBytes += take;
      cursor += take;
      const ready = flushPending();
      if (ready) yield ready;
    }
  }

  const tail = flushPending();
  if (tail) yield tail;
}

export interface SidecarSaveResult {
  localPath: string;
  name: string;
}

export interface SidecarSaveOptions {
  fileName: string;
  chunks: readonly Uint8Array[];
  targetDir?: string;
  conflict?: "rename" | "overwrite";
  timeoutMs?: number;
  singleShotMaxBytes?: number;
  chunkBytes?: number;
  invoke: (method: string, params?: Record<string, unknown>, options?: { timeoutMs?: number }) => Promise<unknown>;
  encodeBase64?: (value: Uint8Array) => string;
  /** 可选调用包装（如 useZmodem 的 withSaveTimeout 兜底定时器），逐 RPC 生效。 */
  wrapCall?: <T>(call: Promise<T>) => Promise<T>;
}

/**
 * 通过 sidecar 把字节块落到本机下载目录：
 * - ≤ `singleShotMaxBytes`（默认 2 MiB）走既有单次 `local/saveFile`；
 * - 超过阈值自动切分块 `local/save/{start,chunk,finish}`，失败时尽力调用
 *   `local/save/cancel` 清理 `.part` 暂存文件。
 */
export async function saveChunksViaSidecar(options: SidecarSaveOptions): Promise<SidecarSaveResult> {
  const {
    fileName,
    chunks,
    targetDir,
    conflict,
    timeoutMs,
    singleShotMaxBytes = SIDECAR_SINGLE_SHOT_MAX_BYTES,
    chunkBytes = SIDECAR_SAVE_CHUNK_BYTES,
    invoke,
    encodeBase64,
    wrapCall,
  } = options;
  const run = <T>(call: Promise<T>): Promise<T> => (wrapCall ? wrapCall(call) : call);
  const rpcOptions = timeoutMs !== undefined ? { timeoutMs } : undefined;
  const conflictParam = conflict === "overwrite" ? "overwrite" : undefined;
  const dirParam = targetDir || undefined;

  let totalBytes = 0;
  for (const chunk of chunks) totalBytes += chunk.byteLength;

  if (totalBytes <= singleShotMaxBytes) {
    const merged = new Uint8Array(totalBytes);
    let offset = 0;
    for (const chunk of chunks) {
      merged.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return run(
      invoke(
        "local/saveFile",
        {
          name: fileName,
          dataBase64: encodeBytesBase64(merged, encodeBase64),
          targetDir: dirParam,
          conflict: conflictParam,
        },
        rpcOptions,
      ) as Promise<SidecarSaveResult>,
    );
  }

  const started = await run(
    invoke(
      "local/save/start",
      {
        name: fileName,
        targetDir: dirParam,
        conflict: conflictParam,
      },
      rpcOptions,
    ) as Promise<{ saveId: string }>,
  );
  const saveId = started.saveId;
  try {
    let offset = 0;
    for (const piece of sliceChunksToMaxBytes(chunks, chunkBytes)) {
      if (!piece.byteLength) continue;
      await run(
        invoke(
          "local/save/chunk",
          {
            saveId,
            offset,
            dataBase64: encodeBytesBase64(piece, encodeBase64),
          },
          rpcOptions,
        ) as Promise<{ written: number; nextOffset: number }>,
      );
      offset += piece.byteLength;
    }
    return await run(invoke("local/save/finish", { saveId }, rpcOptions) as Promise<SidecarSaveResult>);
  } catch (cause) {
    await invoke("local/save/cancel", { saveId }).catch(() => undefined);
    throw cause;
  }
}
