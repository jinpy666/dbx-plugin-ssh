import { describe, expect, it } from "vitest";
import {
  TERMINAL_ENCODINGS,
  TerminalStreamDecoder,
  sanitizeTerminalEncoding,
} from "./terminalEncoding";

describe("sanitizeTerminalEncoding", () => {
  it("keeps whitelist values", () => {
    expect(sanitizeTerminalEncoding("utf-8")).toBe("utf-8");
    expect(sanitizeTerminalEncoding("gbk")).toBe("gbk");
    expect(sanitizeTerminalEncoding("gb18030")).toBe("gb18030");
  });

  it("falls back to utf-8 for junk (default)", () => {
    expect(sanitizeTerminalEncoding("latin-1")).toBe("utf-8");
    expect(sanitizeTerminalEncoding("big5")).toBe("utf-8");
    expect(sanitizeTerminalEncoding(7)).toBe("utf-8");
    expect(sanitizeTerminalEncoding(undefined)).toBe("utf-8");
    // 自定义 fallback 用于会话内切换草稿回填。
    expect(sanitizeTerminalEncoding("junk", "gbk")).toBe("gbk");
  });

  it("exposes exactly the manifest whitelist", () => {
    expect(TERMINAL_ENCODINGS).toEqual(["utf-8", "gbk", "gb18030"]);
  });
});

describe("TerminalStreamDecoder", () => {
  it("passes utf-8 through as raw bytes (xterm keeps its own decoder)", () => {
    const codec = new TerminalStreamDecoder("utf-8");
    const chunk = new TextEncoder().encode("生产");
    expect(codec.decode(chunk)).toBe(chunk);
    // 切回 utf-8 同样透传。
    codec.reset("utf-8");
    expect(codec.decode(new TextEncoder().encode("ls\r"))).toBeInstanceOf(Uint8Array);
  });

  it("decodes GBK double-byte Chinese", () => {
    const codec = new TerminalStreamDecoder("gbk");
    expect(codec.decode(new Uint8Array([0xc9, 0xfa, 0xb2, 0xfa]))).toBe("生产");
  });

  it("decodes ASCII verbatim in gbk mode", () => {
    const codec = new TerminalStreamDecoder("gbk");
    expect(codec.decode(new TextEncoder().encode("ls\r\n"))).toBe("ls\r\n");
  });

  it("carries split multibyte sequences across chunks (streaming)", () => {
    const codec = new TerminalStreamDecoder("gbk");
    expect(codec.decode(new Uint8Array([0xc9]))).toBe("");
    expect(codec.decode(new Uint8Array([0xfa, 0xb2]))).toBe("生");
    expect(codec.decode(new Uint8Array([0xfa]))).toBe("产");
  });

  it("decodes gb18030 four-byte supplementary chars", () => {
    // U+20BB7（𠮷）的 GB18030 四字节编码：按 WHATWG gb18030 四字节映射的
    // 逆变换从码位推导向量（pointer ≥ 189000 段 → cp = pointer − 189000 +
    // 0x10000），验证 TextDecoder("gb18030") 的四字节分支真实可解（增补平面
    // 字符只有 gb18030 能忠实表达）。
    const cp = 0x20bb7;
    const pointer = cp - 0x10000 + 189_000;
    const bytes = new Uint8Array([
      0x81 + Math.floor(pointer / 12600),
      0x30 + (Math.floor(pointer / 1260) % 10),
      0x81 + (Math.floor(pointer / 10) % 126),
      0x30 + (pointer % 10),
    ]);
    const codec = new TerminalStreamDecoder("gb18030");
    expect(codec.decode(bytes)).toBe("\u{20BB7}");
  });

  it("decodeBytes keeps the byte contract (utf-8 ref passthrough, gbk re-encoded utf-8)", () => {
    // 写入链（throttle/outputGate）要求 Uint8Array：utf-8 返回原引用（零拷贝）；
    // gbk 解码文本再按 UTF-8 回编码，xterm 内部解码后显示一致。
    const codec = new TerminalStreamDecoder("gbk");
    const out = codec.decodeBytes(new Uint8Array([0xc9, 0xfa, 0xb2, 0xfa]));
    expect(out).toBeInstanceOf(Uint8Array);
    expect(new TextDecoder().decode(out)).toBe("生产");
    const utf8Codec = new TerminalStreamDecoder("utf-8");
    const chunk = new TextEncoder().encode("ok");
    expect(utf8Codec.decodeBytes(chunk)).toBe(chunk);
  });

  it("reset switches encoding and drops pending carry", () => {
    const codec = new TerminalStreamDecoder("gbk");
    expect(codec.decode(new Uint8Array([0xc9]))).toBe("");
    // 切换编码：旧 carry 丢弃，新编码生效（已渲染内容不重绘是 xterm 惯例）。
    codec.reset("gb18030");
    expect(codec.decode(new Uint8Array([0xc9, 0xfa, 0xb2, 0xfa]))).toBe("生产");
    codec.reset("utf-8");
    const chunk = new TextEncoder().encode("ok");
    expect(codec.decode(chunk)).toBe(chunk);
  });
});
