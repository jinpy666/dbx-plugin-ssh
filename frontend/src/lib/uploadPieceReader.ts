// 上传读侧流水线。上传源（宿主 fileTransfer.read 是 base64 + 每次一个 RPC，
// File API 是切片读取）此前每发一个分片就读一次、读完才发：读与发
// 完全串行，暂存段被「片长 /（读往返 + 发送）」界死。这里按「块」取数——
// 一块 = 若干分片，一次读取；读完一块立刻预取下一块，与本块的分片发送
// 重叠。同一时刻只有一个读在途（不依赖宿主 read 的可重入性）。

/** 一块包含多少个上传分片（1 MiB 分片 × 1 = 1 MiB 一次读取，与 256 KiB × 4 时代的读块等大）。 */
export const UPLOAD_READ_PIECE_FACTOR = 1;

export interface UploadPieceReader {
  /** 下一个不超过 `chunkSize` 的分片；文件读完返回 undefined。 */
  next(): Promise<Uint8Array | undefined>;
}

export function createUploadPieceReader(
  readChunk: (offset: number, length: number) => Promise<Uint8Array>,
  startOffset: number,
  chunkSize: number,
): UploadPieceReader {
  let pieceLength = chunkSize * UPLOAD_READ_PIECE_FACTOR;
  let offset = startOffset;
  let buffer: Uint8Array = new Uint8Array(0);
  let bufferPos = 0;
  let pending: Promise<Uint8Array> | null = null;
  let exhausted = false;

  function startRead(): Promise<Uint8Array> {
    const attempt = (length: number): Promise<Uint8Array> =>
      readChunk(offset, length).catch((cause: unknown) => {
        if (length === chunkSize) throw cause;
        // 仅当读块因子 > 1（pieceLength > chunkSize）时可达：宿主不接受更大的
        // 读长度，这一次按单片长度重试，之后都按单片读。当前因子为 1，
        // pieceLength === chunkSize，都会走上行直接原样抛出真正的读错误。
        pieceLength = chunkSize;
        return attempt(chunkSize);
      });
    const request = attempt(pieceLength);
    // 预取的读可能在调用方已退出（取消）后才落定，别让它变成未处理的拒绝。
    request.catch(() => undefined);
    return request;
  }

  async function next(): Promise<Uint8Array | undefined> {
    if (bufferPos >= buffer.byteLength) {
      if (exhausted) return undefined;
      if (!pending) pending = startRead();
      let piece: Uint8Array;
      try {
        piece = await pending;
      } finally {
        pending = null;
      }
      if (!piece.byteLength) {
        exhausted = true;
        return undefined;
      }
      offset += piece.byteLength;
      buffer = piece;
      bufferPos = 0;
      // 预取下一块：读取与本块的分片发送重叠。
      pending = startRead();
    }
    const end = Math.min(buffer.byteLength, bufferPos + chunkSize);
    const chunk = buffer.subarray(bufferPos, end);
    bufferPos = end;
    return chunk;
  }

  return { next };
}
