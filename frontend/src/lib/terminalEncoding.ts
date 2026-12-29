// 终端字符编码（issue #374）：会话编码状态与渲染边界的流式解码。
//
// 架构分工（与 PROTOCOL「ssh/terminal/encodeText」节一致）：
// - `ssh/terminal/out` 帧内是**原始 PTY 字节**（zmodem/trzsz 带内传输与后端
//   ZMODEM 哨兵检测依赖 8-bit 透明），本模块只在 xterm 写入点做显示解码；
// - utf-8 透传（返回原始字节，xterm 自身按 UTF-8 解码，保持既有路径零改动）；
// - gbk / gb18030 用 WHATWG `TextDecoder("gb18030")` 流式解码（WHATWG 把
//   "gbk" 标签也映射到 GB18030 解码器，故两者共用一个 decoder，超集口径与
//   SFTP 预览的既有行为一致）；跨 chunk 的截断多字节序列由 TextDecoder 的
//   `{stream: true}` carry 承接；
// - 输入方向的 GBK 编码浏览器原生不支持，经 sidecar `ssh/terminal/encodeText`
//   纯转换完成（见 App.vue 输入路由），本模块不负责编码。

export type TerminalEncoding = "utf-8" | "gbk" | "gb18030";

/** 与 manifest `terminal_encoding` options 及 sidecar 白名单同向。 */
export const TERMINAL_ENCODINGS: readonly TerminalEncoding[] = [
  "utf-8",
  "gbk",
  "gb18030",
];

/** 编码值归一：白名单外回落 utf-8（与连接缺省一致）。 */
export function sanitizeTerminalEncoding(
  value: unknown,
  fallback: TerminalEncoding = "utf-8",
): TerminalEncoding {
  return value === "utf-8" || value === "gbk" || value === "gb18030"
    ? value
    : fallback;
}

/** 按会话编码流式解码 PTY 输出。decode() 返回原始字节（utf-8 透传）或
 * 解码文本（gbk/gb18030），调用方直接交给 `terminal.write`（两者都接受）。 */
export class TerminalStreamDecoder {
  private encoding: TerminalEncoding;
  private decoder: TextDecoder | null;

  constructor(encoding: TerminalEncoding) {
    this.encoding = encoding;
    // gbk/gb18030 统一走 GB18030 解码器（超集，WHATWG 标签语义）。
    this.decoder =
      encoding === "utf-8"
        ? null
        : new TextDecoder("gb18030", { fatal: false });
  }

  current(): TerminalEncoding {
    return this.encoding;
  }

  /** 切换会话编码：丢弃旧编码的 carry（已渲染内容不重绘是 xterm 惯例）。 */
  reset(encoding: TerminalEncoding): void {
    if (encoding === this.encoding && this.decoder) {
      // 同编码重置：仅清 carry，保持计数器语义。
      this.decoder = new TextDecoder("gb18030", { fatal: false });
      return;
    }
    this.encoding = encoding;
    this.decoder =
      encoding === "utf-8"
        ? null
        : new TextDecoder("gb18030", { fatal: false });
  }

  decode(chunk: Uint8Array): Uint8Array | string {
    if (!this.decoder) {
      return chunk;
    }
    return this.decoder.decode(chunk, { stream: true });
  }

  /** 字节进字节出（写入链契约）：utf-8 返回原引用（零拷贝透传）；gbk/
   * gb18030 解码后按 UTF-8 回编码，xterm 内部 UTF-8 解码后显示一致。 */
  decodeBytes(chunk: Uint8Array): Uint8Array {
    if (!this.decoder) {
      return chunk;
    }
    return new TextEncoder().encode(this.decoder.decode(chunk, { stream: true }));
  }
}
