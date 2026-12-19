import { describe, expect, it, vi } from "vitest";
import {
  encodeBytesBase64,
  saveChunksViaSidecar,
  SIDECAR_SAVE_CHUNK_BYTES,
  SIDECAR_SINGLE_SHOT_MAX_BYTES,
  sliceChunksToMaxBytes,
} from "./sidecarLocalSave";

function decodeB64(text: string): Uint8Array {
  const bin = atob(text);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) out[i] = bin.charCodeAt(i);
  return out;
}

/** Host plugin bridge serializes every invoke's params to JSON and rejects
 * anything over 2 MiB (pluginHostBridge `enforcePayloadLimit`) — the binding
 * constraint for `local/saveFile` / `local/save/chunk` payloads. */
const HOST_BRIDGE_PARAM_LIMIT_BYTES = 2 * 1024 * 1024;

describe("sidecarLocalSave (issue #361)", () => {
  it("encodes >256KiB buffers to base64 without overflowing the call stack", () => {
    const raw = new Uint8Array(300 * 1024);
    for (let i = 0; i < raw.length; i += 1) raw[i] = i & 0xff;
    const encoded = encodeBytesBase64(raw);
    const roundtrip = decodeB64(encoded);
    expect(roundtrip.length).toBe(raw.length);
    expect(roundtrip[0]).toBe(0);
    expect(roundtrip[255]).toBe(255);
    expect(roundtrip[raw.length - 1]).toBe((raw.length - 1) & 0xff);
  });

  it("repacks mixed small and oversized chunks to exact maxBytes slices", () => {
    const input = [
      new Uint8Array([1, 2, 3]),
      new Uint8Array([4, 5, 6, 7, 8, 9, 10]),
      new Uint8Array([11, 12]),
    ];
    const slices = Array.from(sliceChunksToMaxBytes(input, 4));
    expect(slices.map((s) => Array.from(s))).toEqual([
      [1, 2, 3, 4],
      [5, 6, 7, 8],
      [9, 10, 11, 12],
    ]);
  });

  it("uses single-shot local/saveFile when total bytes stay within the threshold", async () => {
    const invoke = vi.fn(async () => ({ localPath: "/dl/a.log", name: "a.log" }));
    const result = await saveChunksViaSidecar({
      fileName: "a.log",
      chunks: [new Uint8Array([0x61, 0x62]), new Uint8Array([0x63])],
      targetDir: "/dl",
      conflict: "rename",
      timeoutMs: 60_000,
      invoke,
    });
    expect(result).toEqual({ localPath: "/dl/a.log", name: "a.log" });
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(invoke).toHaveBeenCalledWith(
      "local/saveFile",
      { name: "a.log", dataBase64: btoa("abc"), targetDir: "/dl", conflict: undefined },
      { timeoutMs: 60_000 },
    );
  });

  it("streams large files via local/save/{start,chunk,finish} with sequential offsets", async () => {
    const written: Array<{ offset: number; bytes: Uint8Array }> = [];
    const invoke = vi.fn(async (method: string, params?: Record<string, unknown>) => {
      if (method === "local/save/start") return { saveId: "save-1" };
      if (method === "local/save/chunk") {
        const bytes = decodeB64(String(params?.dataBase64 ?? ""));
        written.push({ offset: Number(params?.offset), bytes });
        return { written: bytes.length, nextOffset: Number(params?.offset) + bytes.length };
      }
      if (method === "local/save/finish") return { localPath: "/dl/big.log", name: "big.log" };
      throw new Error(`Unexpected method ${method}`);
    });

    const result = await saveChunksViaSidecar({
      fileName: "big.log",
      chunks: [new Uint8Array([1, 2, 3, 4, 5]), new Uint8Array([6, 7, 8, 9, 10])],
      targetDir: "/dl",
      conflict: "overwrite",
      singleShotMaxBytes: 4,
      chunkBytes: 4,
      invoke,
    });

    expect(result).toEqual({ localPath: "/dl/big.log", name: "big.log" });
    expect(written.map((entry) => [entry.offset, Array.from(entry.bytes)])).toEqual([
      [0, [1, 2, 3, 4]],
      [4, [5, 6, 7, 8]],
      [8, [9, 10]],
    ]);
    expect(invoke).toHaveBeenCalledWith("local/save/start", { name: "big.log", targetDir: "/dl", conflict: "overwrite" }, undefined);
    expect(invoke).toHaveBeenCalledWith("local/save/finish", { saveId: "save-1" }, undefined);
  });

  it("cancels the open sidecar save session when a chunk write fails", async () => {
    const invoke = vi.fn(async (method: string) => {
      if (method === "local/save/start") return { saveId: "save-err" };
      if (method === "local/save/chunk") throw new Error("disk full");
      if (method === "local/save/cancel") return { cancelled: true };
      return {};
    });

    await expect(
      saveChunksViaSidecar({
        fileName: "fail.log",
        chunks: [new Uint8Array(10)],
        singleShotMaxBytes: 4,
        chunkBytes: 4,
        invoke,
      }),
    ).rejects.toThrow("disk full");

    expect(invoke).toHaveBeenCalledWith("local/save/cancel", { saveId: "save-err" });
  });

  it("keeps default single-shot and chunk payloads under the host bridge 2 MiB params budget", async () => {
    // 2 MiB raw per chunk produced a ~2.67 MB base64 param and the real host
    // bridge rejected the very first chunk with "Plugin bridge request is too
    // large" (issue #361 复发) — the defaults must serialize under the cap.
    const jsonBytes = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).byteLength;
    const chunkParams: Record<string, unknown>[] = [];
    let singleShotParams: Record<string, unknown> | undefined;
    const invoke = vi.fn(async (method: string, params?: Record<string, unknown>) => {
      if (method === "local/saveFile") {
        singleShotParams = params;
        return { localPath: "/dl/a.log", name: "a.log" };
      }
      if (method === "local/save/start") return { saveId: "save-bridge" };
      if (method === "local/save/chunk") {
        chunkParams.push(params!);
        return { written: 1, nextOffset: 1 };
      }
      if (method === "local/save/finish") return { localPath: "/dl/big.log", name: "big.log" };
      throw new Error(`Unexpected method ${method}`);
    });

    await saveChunksViaSidecar({ fileName: "a.log", chunks: [new Uint8Array(SIDECAR_SINGLE_SHOT_MAX_BYTES)], invoke });
    if (!singleShotParams) throw new Error("single-shot save was not used");
    expect(jsonBytes(singleShotParams)).toBeLessThanOrEqual(HOST_BRIDGE_PARAM_LIMIT_BYTES);

    await saveChunksViaSidecar({ fileName: "big.log", chunks: [new Uint8Array(3 * SIDECAR_SAVE_CHUNK_BYTES + 7)], invoke });
    expect(chunkParams.length).toBeGreaterThan(1);
    for (const params of chunkParams) {
      expect(jsonBytes(params)).toBeLessThanOrEqual(HOST_BRIDGE_PARAM_LIMIT_BYTES);
    }
  });
});
