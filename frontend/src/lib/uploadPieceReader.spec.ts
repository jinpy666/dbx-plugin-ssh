// 上传读侧流水线（lib/uploadPieceReader）：按块读取、单片交付；同一时刻只有
// 一个读在途且与本块的分片发送重叠；短读按实际长度续读；大块读取报错时
// 退回单片长度；文件尾返回 undefined。

import { describe, expect, it, vi } from "vitest";
import { createUploadPieceReader, UPLOAD_READ_PIECE_FACTOR } from "./uploadPieceReader";

const K = 1024;
const CHUNK = 256 * K;
const PIECE = CHUNK * UPLOAD_READ_PIECE_FACTOR;

/** 用一段字节当文件：readChunk 按偏移切片，可选每次最多返回 `cap` 字节。 */
function source(bytes: Uint8Array, cap = Infinity) {
  const calls: Array<[number, number]> = [];
  const readChunk = vi.fn(async (offset: number, length: number) => {
    calls.push([offset, length]);
    return bytes.subarray(offset, Math.min(bytes.byteLength, offset + Math.min(length, cap)));
  });
  return { readChunk, calls };
}

/** Cheap byte equality for multi-MiB buffers (deep equality is far too slow). */
function sameBytes(left: Uint8Array, right: Uint8Array): boolean {
  if (left.byteLength !== right.byteLength) return false;
  for (let index = 0; index < left.byteLength; index++) {
    if (left[index] !== right[index]) return false;
  }
  return true;
}

function pattern(size: number): Uint8Array {
  return Uint8Array.from({ length: size }, (_, index) => (index * 7 + (index >> 9)) & 0xff);
}

async function drain(reader: ReturnType<typeof createUploadPieceReader>) {
  const parts: Uint8Array[] = [];
  const sizes: number[] = [];
  for (let chunk = await reader.next(); chunk; chunk = await reader.next()) {
    sizes.push(chunk.byteLength);
    parts.push(chunk);
  }
  const bytes = new Uint8Array(sizes.reduce((sum, size) => sum + size, 0));
  let at = 0;
  for (const part of parts) {
    bytes.set(part, at);
    at += part.byteLength;
  }
  return { bytes, sizes };
}

describe("uploadPieceReader", () => {
  it("delivers chunk-size pieces in order while reading whole blocks per call", async () => {
    const bytes = pattern(2 * PIECE + 3 * CHUNK + 100);
    const { readChunk, calls } = source(bytes);
    const { bytes: got, sizes } = await drain(createUploadPieceReader(readChunk, 0, CHUNK));
    expect(sameBytes(got, bytes)).toBe(true);
    expect(sizes.slice(0, -1).every((size) => size === CHUNK)).toBe(true);
    expect(sizes.at(-1)).toBe(100);
    // Two full blocks, a third clipped by the end of the file, one past EOF.
    expect(calls.map(([offset, length]) => [offset, length])).toEqual([
      [0, PIECE], [PIECE, PIECE], [2 * PIECE, PIECE], [bytes.byteLength, PIECE],
    ]);
  });

  it("keeps exactly one read in flight and starts the next before the block is consumed", async () => {
    const bytes = pattern(PIECE + CHUNK);
    const { readChunk, calls } = source(bytes);
    const reader = createUploadPieceReader(readChunk, 0, CHUNK);
    // Reading is lazy: nothing happens until the first piece is asked for.
    expect(calls).toHaveLength(0);
    expect(sameBytes((await reader.next())!, bytes.subarray(0, CHUNK))).toBe(true);
    // The first block has landed and is being sent piece by piece: the second
    // read is already running alongside, but no third was issued.
    expect(calls).toEqual([[0, PIECE], [PIECE, PIECE]]);
    expect(calls[1]).toEqual([PIECE, PIECE]);
    for (let i = 1; i < UPLOAD_READ_PIECE_FACTOR; i++) await reader.next();
    expect(calls).toHaveLength(2);
  });

  it("continues from wherever a short read stopped", async () => {
    const bytes = pattern(PIECE + 5);
    // The host caps every read at 100 KiB whatever is asked for.
    const { readChunk } = source(bytes, 100 * K);
    const { bytes: got, sizes } = await drain(createUploadPieceReader(readChunk, 0, CHUNK));
    expect(sameBytes(got, bytes)).toBe(true);
    // Pieces come from the short reads and never exceed the chunk size.
    expect(Math.max(...sizes)).toBe(100 * K);
  });

  it("reports the end of the file with undefined, once", async () => {
    const bytes = pattern(CHUNK + 10);
    const { readChunk } = source(bytes);
    const reader = createUploadPieceReader(readChunk, 0, CHUNK);
    expect((await reader.next())?.byteLength).toBe(CHUNK);
    expect((await reader.next())?.byteLength).toBe(10);
    expect(await reader.next()).toBeUndefined();
    expect(await reader.next()).toBeUndefined();
  });

  it("falls back to chunk-size reads when the host rejects the larger length", async () => {
    const bytes = pattern(3 * CHUNK + 7);
    const readChunk = vi.fn(async (offset: number, length: number) => {
      if (length > CHUNK) throw new Error("read length too large");
      return bytes.subarray(offset, offset + length);
    });
    const { bytes: got } = await drain(createUploadPieceReader(readChunk, 0, CHUNK));
    expect(sameBytes(got, bytes)).toBe(true);
    // One rejected large read, then only chunk-size reads.
    expect(readChunk.mock.calls[0]).toEqual([0, PIECE]);
    expect(readChunk.mock.calls.slice(1).every(([, length]) => length === CHUNK)).toBe(true);
  });

  it("surfaces a genuine read error instead of hiding it behind the fallback", async () => {
    const readChunk = vi.fn(async () => {
      throw new Error("disk gone");
    });
    await expect(createUploadPieceReader(readChunk, 0, CHUNK).next()).rejects.toThrow("disk gone");
  });

  it("starts from the resume offset", async () => {
    const bytes = pattern(PIECE + CHUNK);
    const start = 3 * CHUNK + 17;
    const { readChunk } = source(bytes);
    const { bytes: got } = await drain(createUploadPieceReader(readChunk, start, CHUNK));
    expect(sameBytes(got, bytes.subarray(start))).toBe(true);
    expect(readChunk.mock.calls[0]).toEqual([start, PIECE]);
  });

  it("returns empty for an empty file without looping", async () => {
    const { readChunk, calls } = source(new Uint8Array());
    const reader = createUploadPieceReader(readChunk, 0, CHUNK);
    expect(await reader.next()).toBeUndefined();
    expect(await reader.next()).toBeUndefined();
    expect(calls).toHaveLength(1);
  });
});
