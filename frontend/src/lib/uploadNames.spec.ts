// 批次内重名让位（uploadNames.reserveUploadName）单测：同批两个同名条目
// 不能静默互相覆盖（后写覆盖前写，用户看到只传了一部分），第二个同名项按
// `name (1).ext` 规则让位；覆盖扩展名识别（只看最后一段）、无扩展名、连续
// 多次重名与目录段边界。

import { describe, expect, it } from "vitest";
import { reserveUploadName } from "./uploadNames";

describe("reserveUploadName (batch-internal name yielding)", () => {
  it("keeps the first occurrence and reserves it", () => {
    const reserved = new Set<string>();
    expect(reserveUploadName("a.txt", reserved)).toBe("a.txt");
    expect(reserved.has("a.txt")).toBe(true);
  });

  it("yields a duplicate to `name (1).ext` keeping the extension", () => {
    // 简报约定的让位形状：`name (1).ext`（stem + 序号 + 原扩展名）。
    const reserved = new Set(["a.txt"]);
    expect(reserveUploadName("a.txt", reserved)).toBe("a (1).txt");
  });

  it("yields extension-less duplicates as `name (1)`", () => {
    const reserved = new Set(["Makefile"]);
    expect(reserveUploadName("Makefile", reserved)).toBe("Makefile (1)");
  });

  it("yields consecutive duplicates as (2), (3), …", () => {
    const reserved = new Set(["a.txt", "a (1).txt"]);
    expect(reserveUploadName("a.txt", reserved)).toBe("a (2).txt");
  });

  it("only treats a dot inside the last path segment as an extension", () => {
    // `a.b/file` 的点不在最后一段：让位后缀要接在整段之后而不是拆出 stem "a"。
    const reserved = new Set(["a.b/file"]);
    expect(reserveUploadName("a.b/file", reserved)).toBe("a.b/file (1)");
  });

  it("yields a taken yielding-name again by appending another counter", () => {
    // 连续多次重名：a.txt → a (1).txt → a (2).txt；对已被让位的名字再让位
    // 继续外扩序号，永不碰撞。
    const reserved = new Set(["a.txt", "a (1).txt", "a (2).txt"]);
    expect(reserveUploadName("a (1).txt", reserved)).toBe("a (1) (1).txt");
    expect(reserveUploadName("a.txt", reserved)).toBe("a (3).txt");
  });

  it("honours dotfile names (.gitignore has no extension)", () => {
    const reserved = new Set([".gitignore"]);
    expect(reserveUploadName(".gitignore", reserved)).toBe(".gitignore (1)");
  });

  it("works without a reserved set (pass-through)", () => {
    expect(reserveUploadName("a.txt")).toBe("a.txt");
  });
});
