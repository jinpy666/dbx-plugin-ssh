import { describe, expect, it, vi } from "vitest";
import {
  TERMINAL_FONT_CUSTOM,
  TERMINAL_FONT_FOLLOW_HOST,
  TERMINAL_FONT_PRESETS,
  useTerminalFontDraft,
} from "./useTerminalFontDraft";
import { TERMINAL_FONT_MAX, TERMINAL_FONT_MIN } from "../lib/terminalZoom";

// 终端字体设置控件态（#31，自 SettingsDialog 纯搬移）：哨兵值只作选择器键，
// 写入前映射回 null/真实字体串；应用后本地回显必须与落盘值一致（防草稿漂移）。

function mount(options: { fontSize?: number; hostSize?: number } = {}) {
  const applyFont = vi.fn();
  const fontSize = options.fontSize ?? 14;
  const hostSize = options.hostSize ?? 13;
  const draft = useTerminalFontDraft({
    terminalFontSize: () => fontSize,
    hostFontSize: () => hostSize,
    applyFont,
  });
  return { draft, applyFont, fontSize, hostSize };
}

describe("useTerminalFontDraft initial state", () => {
  it("echoes the current terminal size and follows the host by default", () => {
    const { draft } = mount({ fontSize: 16 });
    expect(draft.terminalFontFamilyChoice.value).toBe(TERMINAL_FONT_FOLLOW_HOST);
    expect(draft.terminalFontCustomDraft.value).toBe("");
    expect(draft.terminalFontSizeDraft.value).toBe("16");
  });
});

describe("syncFontControls", () => {
  it("maps a null family to the follow-host sentinel", () => {
    const { draft } = mount();
    draft.syncFontControls(null, 15);
    expect(draft.terminalFontFamilyChoice.value).toBe(TERMINAL_FONT_FOLLOW_HOST);
    expect(draft.terminalFontCustomDraft.value).toBe("");
    expect(draft.terminalFontSizeDraft.value).toBe("15");
  });

  it("selects a known preset family", () => {
    const { draft } = mount();
    const preset = TERMINAL_FONT_PRESETS[0]!.value;
    draft.syncFontControls(preset, 12);
    expect(draft.terminalFontFamilyChoice.value).toBe(preset);
    expect(draft.terminalFontCustomDraft.value).toBe("");
    expect(draft.terminalFontSizeDraft.value).toBe("12");
  });

  it("falls back to the custom branch for an unknown family", () => {
    const { draft } = mount();
    draft.syncFontControls("'Comic Sans MS', monospace", 12);
    expect(draft.terminalFontFamilyChoice.value).toBe(TERMINAL_FONT_CUSTOM);
    expect(draft.terminalFontCustomDraft.value).toBe("'Comic Sans MS', monospace");
  });
});

describe("onTerminalFontFamilyChoice", () => {
  it("applies a preset immediately with the terminal's current size", () => {
    const { draft, applyFont } = mount({ fontSize: 18 });
    draft.onTerminalFontFamilyChoice("Menlo, Monaco, monospace");
    expect(applyFont).toHaveBeenCalledWith({ family: "Menlo, Monaco, monospace", size: 18 });
    expect(draft.terminalFontFamilyChoice.value).toBe("Menlo, Monaco, monospace");
  });

  it("maps the follow-host sentinel to a null family", () => {
    const { draft, applyFont } = mount();
    draft.onTerminalFontFamilyChoice(TERMINAL_FONT_FOLLOW_HOST);
    expect(applyFont).toHaveBeenCalledWith({ family: null, size: 14 });
  });

  it("only expands the custom input without applying", () => {
    const { draft, applyFont } = mount();
    draft.onTerminalFontFamilyChoice(TERMINAL_FONT_CUSTOM);
    expect(applyFont).not.toHaveBeenCalled();
    expect(draft.terminalFontFamilyChoice.value).toBe(TERMINAL_FONT_CUSTOM);
  });
});

describe("applyTerminalFontFromControls", () => {
  it("applies the trimmed custom family and the typed size", () => {
    const { draft, applyFont } = mount();
    draft.terminalFontFamilyChoice.value = TERMINAL_FONT_CUSTOM;
    draft.terminalFontCustomDraft.value = "  'My Mono', monospace  ";
    draft.terminalFontSizeDraft.value = "20";
    draft.applyTerminalFontFromControls();
    expect(applyFont).toHaveBeenCalledWith({ family: "'My Mono', monospace", size: 20 });
    // 应用后回显真实覆盖态：非预置字体留在自定义分支。
    expect(draft.terminalFontFamilyChoice.value).toBe(TERMINAL_FONT_CUSTOM);
    expect(draft.terminalFontCustomDraft.value).toBe("'My Mono', monospace");
    expect(draft.terminalFontSizeDraft.value).toBe("20");
  });

  it("treats an empty custom family as follow-host", () => {
    const { draft, applyFont } = mount();
    draft.terminalFontFamilyChoice.value = TERMINAL_FONT_CUSTOM;
    draft.terminalFontCustomDraft.value = "   ";
    draft.applyTerminalFontFromControls();
    expect(applyFont).toHaveBeenCalledWith({ family: null, size: 14 });
    expect(draft.terminalFontFamilyChoice.value).toBe(TERMINAL_FONT_FOLLOW_HOST);
  });

  it("falls back to the host size for invalid input and clamps out-of-range sizes", () => {
    const { draft, applyFont } = mount({ hostSize: 13 });
    draft.terminalFontSizeDraft.value = "not-a-number";
    draft.applyTerminalFontFromControls();
    expect(applyFont).toHaveBeenLastCalledWith({ family: null, size: 13 });

    draft.terminalFontSizeDraft.value = String(TERMINAL_FONT_MAX + 40);
    draft.applyTerminalFontFromControls();
    expect(applyFont).toHaveBeenLastCalledWith({ family: null, size: TERMINAL_FONT_MAX });

    draft.terminalFontSizeDraft.value = String(TERMINAL_FONT_MIN - 5);
    draft.applyTerminalFontFromControls();
    expect(applyFont).toHaveBeenLastCalledWith({ family: null, size: TERMINAL_FONT_MIN });
  });
});
