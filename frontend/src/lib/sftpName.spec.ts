import { describe, expect, it } from "vitest";
import {
  displayPathToWire,
  hasLossyChars,
  hasWireEscapes,
  sanitizeNameEncoding,
  wireEscapeEncodedBytes,
} from "./sftpName";

describe("sanitizeNameEncoding", () => {
  it("keeps whitelist values", () => {
    expect(sanitizeNameEncoding("auto")).toBe("auto");
    expect(sanitizeNameEncoding("latin-1")).toBe("latin-1");
    // #374：GBK / GB18030 进入文件名编码白名单（与 sidecar 同向）。
    expect(sanitizeNameEncoding("gbk")).toBe("gbk");
    expect(sanitizeNameEncoding("gb18030")).toBe("gb18030");
  });

  it("falls back to auto for junk", () => {
    expect(sanitizeNameEncoding("big5")).toBe("auto");
    expect(sanitizeNameEncoding(7)).toBe("auto");
    expect(sanitizeNameEncoding(undefined)).toBe("auto");
    // 自定义 fallback 用于设置草稿回填。
    expect(sanitizeNameEncoding("junk", "latin-1")).toBe("latin-1");
  });
});

describe("hasLossyChars", () => {
  it("detects replacement chars from lossy decoding", () => {
    expect(hasLossyChars("caf\uFFFD.txt")).toBe(true);
    expect(hasLossyChars("café.txt")).toBe(false);
    expect(hasLossyChars("")).toBe(false);
  });
});

describe("hasWireEscapes", () => {
  it("detects percent escapes on wire names", () => {
    expect(hasWireEscapes("caf%E9.txt")).toBe(true);
    expect(hasWireEscapes("a%ff")).toBe(true);
    expect(hasWireEscapes("100%.txt")).toBe(false);
    expect(hasWireEscapes("%2G")).toBe(false);
    expect(hasWireEscapes("café.txt")).toBe(false);
  });
});

describe("displayPathToWire", () => {
  it("passes ASCII paths through untouched", () => {
    expect(displayPathToWire("/home/user/uploads")).toBe("/home/user/uploads");
    expect(displayPathToWire("/")).toBe("/");
    expect(displayPathToWire("")).toBe("");
  });

  it("escapes latin-1 range chars as %XX and self-escapes %", () => {
    // é (U+00E9) → 0xE9 字节的转义形式（sidecar escape_wire 同款大写十六进制）。
    expect(displayPathToWire("/tmp/café")).toBe("/tmp/caf%E9");
    expect(displayPathToWire("naïve")).toBe("na%EFve");
    // '%' 自转义：字面 %XX 输入经 sidecar unescape_wire 还原不吞。
    expect(displayPathToWire("/tmp/100%.txt")).toBe("/tmp/100%25.txt");
    expect(displayPathToWire("a%41b")).toBe("a%2541b");
  });

  it("passes non-latin-1 chars through as UTF-8 fallback", () => {
    // >U+00FF 的字符与 sidecar latin1_encode_display 的 UTF-8 兜底一致。
    expect(displayPathToWire("/data/生产环境")).toBe("/data/生产环境");
    expect(displayPathToWire("/tmp/café/生产")).toBe("/tmp/caf%E9/生产");
  });
});

describe("wireEscapeEncodedBytes (#374)", () => {
  it("escapes high bytes as %XX and self-escapes %", () => {
    // GBK「生产」字节 → 逐字节转义；sidecar unescape_wire 字节级还原闭环。
    expect(wireEscapeEncodedBytes(new Uint8Array([0xc9, 0xfa, 0xb2, 0xfa]))).toBe(
      "%C9%FA%B2%FA",
    );
    // '%' 自转义（字节 0x25）。
    expect(wireEscapeEncodedBytes(new TextEncoder().encode("100%.txt"))).toBe(
      "100%25.txt",
    );
    // ASCII（含 GBK 尾字节域 0x40..0x7E 的字面量）透传，unescape 后仍是
    // 同一组字节。
    expect(wireEscapeEncodedBytes(new TextEncoder().encode("a.txt"))).toBe("a.txt");
    expect(wireEscapeEncodedBytes(new Uint8Array([0x81, 0x40]))).toBe("%81@");
    expect(wireEscapeEncodedBytes(new Uint8Array([]))).toBe("");
  });
});
