import { describe, expect, it } from "vitest";
import { advanceSplitSuggestionLine } from "./splitSuggestionLine";

describe("advanceSplitSuggestionLine", () => {
  it("按键入字符追加并支持退格", () => {
    expect(advanceSplitSuggestionLine("", "l")).toBe("l");
    expect(advanceSplitSuggestionLine("ls", " ")).toBe("ls ");
    expect(advanceSplitSuggestionLine("ls ", "-la")).toBe("ls -la");
    expect(advanceSplitSuggestionLine("ls -la", "\u007f")).toBe("ls -l");
  });

  it("回车、换行与 Ctrl+C 清空当前行", () => {
    expect(advanceSplitSuggestionLine("ls -la", "\r")).toBe("");
    expect(advanceSplitSuggestionLine("git status", "\n")).toBe("");
    expect(advanceSplitSuggestionLine("cat file", "\u0003")).toBe("");
  });

  it("Ctrl+U 清行、Ctrl+W 删词与主终端行模型一致", () => {
    expect(advanceSplitSuggestionLine("cd /opt/aaa", "\u0015")).toBe("");
    expect(advanceSplitSuggestionLine("git status", "\u0017")).toBe("git ");
  });

  it("ESC 序列整块跳过、Tab 不改行缓冲", () => {
    expect(advanceSplitSuggestionLine("ls", "\u001b[A")).toBe("ls");
    expect(advanceSplitSuggestionLine("ls", "\t")).toBe("ls");
  });

  it("忽略不可打印控制字节，保留非 ASCII 文本", () => {
    expect(advanceSplitSuggestionLine("", "\u0001")).toBe("");
    expect(advanceSplitSuggestionLine("", "中文")).toBe("中文");
  });

  it("多字符片段按顺序推进，内嵌回车后继续键入", () => {
    expect(advanceSplitSuggestionLine("old", "ls\rpwd")).toBe("pwd");
  });
});