import { describe, expect, it } from "vitest";
import { createWebkitInputController, isMacWebkitInputFallbackRequired } from "./terminalWebkitInput";

const keydown = (key: string, keyCode: number, at: number, isComposing = false) => ({
  key,
  keyCode,
  ctrlKey: false,
  metaKey: false,
  altKey: false,
  isComposing,
  at,
});
const input = (data: string, at: number, isComposing = false) => ({ data, inputType: "insertText", isComposing, at });

describe("macOS WebKit terminal input fallback", () => {
  it("emits every character when input precedes keyCode=229 keydown", () => {
    const controller = createWebkitInputController();

    expect(controller.input(input("c", 10))).toBe("c");
    expect(controller.keydown(keydown("c", 229, 11))).toBe("suppress");
    expect(controller.input(input("l", 40))).toBe("l");
    expect(controller.keydown(keydown("l", 229, 41))).toBe("suppress");
    expect(controller.input(input("e", 70))).toBe("e");
    expect(controller.keydown(keydown("e", 229, 71))).toBe("suppress");
  });

  it("handles keyCode=229 before input without starting xterm's deferred diff", () => {
    const controller = createWebkitInputController();

    expect(controller.keydown(keydown("x", 229, 10))).toBe("suppress");
    expect(controller.input(input("x", 11))).toBe("x");
  });

  it("leaves normal keydown-first input on xterm's path", () => {
    const controller = createWebkitInputController();

    expect(controller.keydown(keydown("a", 65, 10))).toBe("pass");
    expect(controller.input(input("a", 11))).toBeUndefined();
    expect(controller.keydown(keydown("b", 66, 20))).toBe("pass");
    expect(controller.input(input("b", 21))).toBeUndefined();
  });

  it("does not intercept real composition input or its immediate commit", () => {
    const controller = createWebkitInputController();
    controller.compositionStart();

    expect(controller.keydown(keydown("a", 229, 10, true))).toBe("pass");
    expect(controller.input(input("a", 11, true))).toBeUndefined();
    controller.compositionEnd(20);
    // Within the 5 ms settle window the adapter still stays quiet.
    expect(controller.input(input("a", 21))).toBeUndefined();
  });

  it("suppresses IME-commit ASCII inserts after CJK-to-English switch", () => {
    const controller = createWebkitInputController();
    controller.compositionStart();

    // Simulate typing "dock" while the CJK IME is active: each keystroke
    // arrives as keyCode=229 with isComposing=true.
    for (const ch of "dock") {
      expect(controller.keydown(keydown(ch, 229, 10, true))).toBe("pass");
      expect(controller.input(input(ch, 11, true))).toBeUndefined();
    }

    // User switches to English — composition ends.
    controller.compositionEnd(20);

    // The IME fires insertText input events for the already-committed ASCII
    // characters. xterm's own IME path emits the full string through onData,
    // so the adapter must suppress these duplicates.
    expect(controller.input(input("d", 30))).toBeUndefined();
    expect(controller.input(input("o", 35))).toBeUndefined();
    expect(controller.input(input("c", 40))).toBeUndefined();
    expect(controller.input(input("k", 45))).toBeUndefined();

    // After the suppression window, normal typing resumes.
    expect(controller.keydown(keydown("x", 88, 200))).toBe("pass");
    expect(controller.input(input("x", 201))).toBeUndefined();
  });

  it("keeps post-composition suppression limited to the 80 ms window", () => {
    const controller = createWebkitInputController();
    controller.compositionStart();
    controller.keydown(keydown("ni", 229, 10, true));
    controller.compositionEnd(20);

    // Inside the window (past the 5 ms settle): suppressed.
    expect(controller.input(input("x", 60))).toBeUndefined();
    // Outside the window (compositionEnd + 80 ms): emitted again.
    expect(controller.input(input("x", 120))).toBe("x");
  });

  it("suppresses xterm input processing after CJK IME commit", () => {
    const controller = createWebkitInputController();
    controller.compositionStart();
    for (const ch of "dock") {
      controller.keydown(keydown(ch, 229, 10, true));
    }
    controller.compositionEnd(20);

    // Within the suppression window, xterm's own input processing should be
    // suppressed to prevent double-emission.
    expect(controller.shouldSuppressXtermInput(30)).toBe(true);
    expect(controller.shouldSuppressXtermInput(90)).toBe(true);

    // After the window, xterm should process normally.
    expect(controller.shouldSuppressXtermInput(200)).toBe(false);
  });

  it("does not suppress xterm input without IME keydowns during composition", () => {
    const controller = createWebkitInputController();
    controller.compositionStart();
    controller.compositionEnd(10);

    // No keyCode=229 keydowns during composition — xterm should not be suppressed.
    expect(controller.shouldSuppressXtermInput(50)).toBe(false);
  });

  it("suppresses xterm input processing while composition is still open", () => {
    const controller = createWebkitInputController();
    controller.compositionStart();
    controller.keydown(keydown("h", 229, 10, true));

    // 组合开启期间 xterm 自身的 input 处理一律抑制（fork 0.1.9 加固口径）：
    // 组合文本只由 compositionend 的 onData 通道发出一次。
    expect(controller.shouldSuppressXtermInput(5000)).toBe(true);
    expect(controller.input(input("h", 5001, true))).toBeUndefined();

    controller.compositionEnd(5002);
    expect(controller.shouldSuppressXtermInput(5003)).toBe(true);
  });

  it("does not suppress normal typing right after compositionEnd without IME keydowns", () => {
    const controller = createWebkitInputController();
    controller.compositionStart();
    controller.compositionEnd(10);

    // No keyCode=229 keydowns happened during composition, so the adapter
    // should NOT suppress — the user is genuinely typing after the switch.
    expect(controller.keydown(keydown("a", 65, 50))).toBe("pass");
    expect(controller.input(input("a", 51))).toBeUndefined();
  });

  it("leaves paste input types alone even inside the suppression window", () => {
    const controller = createWebkitInputController();
    controller.compositionStart();
    controller.keydown(keydown("h", 229, 10, true));
    controller.compositionEnd(20);

    // Paste rides a different inputType and never reaches the adapter's
    // direct-text path (App.vue intercepts paste at the host capture phase),
    // so the adapter neither emits nor rewrites pasted content.
    expect(controller.input({ data: "ls -la", inputType: "insertFromPaste", isComposing: false, at: 40 })).toBeUndefined();
    expect(controller.shouldSuppressXtermInput(40)).toBe(true);
  });

  it("normalizes WebKit non-breaking space and ignores shortcuts/non-ASCII text", () => {
    const controller = createWebkitInputController();

    expect(controller.input(input("\u00a0", 10))).toBe(" ");
    expect(controller.keydown({ ...keydown("v", 229, 20), metaKey: true })).toBe("pass");
    expect(controller.input(input("你", 30))).toBeUndefined();
  });

  it("only enables the adapter on macOS", () => {
    expect(isMacWebkitInputFallbackRequired("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)")).toBe(true);
    expect(isMacWebkitInputFallbackRequired("Mozilla/5.0 (Windows NT 10.0; Win64; x64)")).toBe(false);
  });
});

// —— IME 加固（吸收 dbx-plugin-remotex 0.1.9）——
describe("webkit controller IME hardening", () => {
  const base = { ctrlKey: false, metaKey: false, altKey: false, at: 1000 };

  it("suppresses lock keys during composition and the post-commit window", () => {
    const c = createWebkitInputController();
    c.compositionStart();
    expect(c.keydown({ ...base, key: "CapsLock", code: "CapsLock", keyCode: 20, isComposing: true })).toBe("suppress");
    c.compositionEnd(1000);
    // 组合刚结束（80ms 抑制窗内）的锁键后续 keydown 同样吞掉。
    expect(c.keydown({ ...base, key: "CapsLock", code: "CapsLock", keyCode: 20, isComposing: false })).toBe("suppress");
  });

  it("recognizes WKWebView Caps Lock via macOS virtual key code 57 but keeps digit 9", () => {
    const c = createWebkitInputController();
    c.compositionStart();
    expect(c.keydown({ ...base, key: "Unidentified", code: "CapsLock", keyCode: 57, isComposing: true })).toBe("suppress");
    // keyCode 57 也是数字 9 的 DOM 键码：数字 9 组合中经吞键分支（非修饰键），
    // 但绝不能被当成锁键在组合外误吞。
    c.compositionEnd(1000);
    expect(c.keydown({ ...base, key: "9", code: "Digit9", keyCode: 57, isComposing: false, at: 5000 })).toBe("pass");
  });

  it("swallows non-IME, non-modifier keydowns mid-composition", () => {
    const c = createWebkitInputController();
    c.compositionStart();
    expect(c.keydown({ ...base, key: "Escape", keyCode: 27, isComposing: true })).toBe("suppress");
    // 修饰键放行（xterm CompositionHelper 对 16/17/18 直接返回）。
    expect(c.keydown({ ...base, key: "Shift", keyCode: 16, isComposing: true })).toBe("pass");
    // 229 组合中照旧 pass（并记住标记）。
    expect(c.keydown({ ...base, key: "Process", keyCode: 229, isComposing: true })).toBe("pass");
  });

  it("suppresses stray keyCode=229 keydowns outside composition (post-commit Process shapes)", () => {
    const c = createWebkitInputController();
    // 非 composition、key 名为多字节的 229：旧逻辑经 !key 门放行到 xterm，
    // 会武装 textarea diff 造成提交后双打；现在必须吞掉。
    expect(c.keydown({ ...base, key: "Process", keyCode: 229, isComposing: false })).toBe("suppress");
  });

  it("suppresses any keydown inside the post-commit settle window", () => {
    const c = createWebkitInputController();
    c.compositionStart();
    c.compositionEnd(1000);
    // 组合后 5ms 内的非 229 非 229 键会取消 xterm 待发的组合文本。
    expect(c.keydown({ ...base, key: "Escape", keyCode: 27, isComposing: false, at: 1002 })).toBe("suppress");
    // 窗口外恢复正常。
    expect(c.keydown({ ...base, key: "a", keyCode: 65, isComposing: false, at: 1100 })).toBe("pass");
  });

  it("always suppresses xterm input while composition is open and exposes settle check", () => {
    const c = createWebkitInputController();
    c.compositionStart();
    expect(c.shouldSuppressXtermInput(1000)).toBe(true);
    c.compositionEnd(1000);
    expect(c.isPastCompositionSettle(1015)).toBe(true);
    expect(c.isPastCompositionSettle(1003)).toBe(false);
  });
});
