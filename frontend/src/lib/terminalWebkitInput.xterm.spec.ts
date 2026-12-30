// @vitest-environment happy-dom
// macOS WKWebView IME fallback 的真实 xterm 集成锚点（吸收 dbx-plugin-remotex
// 0.1.9）：直接驱动 @xterm/xterm 6.x 的 CompositionHelper，端到端锁死
// 「预输入泄漏进 PTY / dock → dockdock」回归。xterm 的 DOM 渲染器需要 2D
// canvas 上下文，happy-dom 未实现，本文件内安装最小桩。
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Terminal } from "@xterm/xterm";
import { installMacWebkitInputFallback } from "./terminalWebkitInput";

const MAC_UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)";

let savedGetContext: typeof HTMLCanvasElement.prototype.getContext;
let savedOffscreen: unknown;

beforeAll(() => {
  savedGetContext = HTMLCanvasElement.prototype.getContext;
  savedOffscreen = (globalThis as { OffscreenCanvas?: unknown }).OffscreenCanvas;
  delete (globalThis as { OffscreenCanvas?: unknown }).OffscreenCanvas;
  const fakeCtx = {
    measureText: (text: string) => ({ width: text.length * 8 }),
    fillText: () => undefined,
    save: () => undefined,
    restore: () => undefined,
    clearRect: () => undefined,
    fillRect: () => undefined,
    setTransform: () => undefined,
    scale: () => undefined,
    translate: () => undefined,
    font: "",
    textBaseline: "",
    fillStyle: "",
  };
  (HTMLCanvasElement.prototype as unknown as { getContext: () => unknown }).getContext = () => fakeCtx;
});

afterAll(() => {
  HTMLCanvasElement.prototype.getContext = savedGetContext;
  if (savedOffscreen !== undefined) {
    (globalThis as { OffscreenCanvas?: unknown }).OffscreenCanvas = savedOffscreen;
  }
});

function setupTerminal() {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const terminal = new Terminal({ allowProposedApi: true, cols: 40, rows: 10 });
  const emitted: string[] = [];
  terminal.onData((data) => emitted.push(data));
  terminal.open(host);
  const textarea = terminal.textarea!;
  const dispose = installMacWebkitInputFallback({
    terminal,
    onData: (data) => emitted.push(data),
    userAgent: MAC_UA,
  });
  textarea.focus();
  return {
    terminal,
    textarea,
    emitted,
    cleanup: () => {
      dispose?.();
      terminal.dispose();
      host.remove();
    },
  };
}

function dispatchKeydown(
  target: HTMLElement,
  init: { key: string; code?: string; keyCode: number; isComposing?: boolean },
) {
  const event = new KeyboardEvent("keydown", {
    key: init.key,
    code: init.code ?? "",
    bubbles: true,
    cancelable: true,
  });
  Object.defineProperty(event, "keyCode", { value: init.keyCode });
  Object.defineProperty(event, "which", { value: init.keyCode });
  Object.defineProperty(event, "isComposing", { value: init.isComposing ?? false });
  const notCancelled = target.dispatchEvent(event);
  return { notCancelled, defaultPrevented: event.defaultPrevented };
}

const flush = (ms = 20) => new Promise((resolve) => setTimeout(resolve, ms));

function startComposition(textarea: HTMLTextAreaElement, text: string) {
  textarea.value = "";
  textarea.dispatchEvent(new CompositionEvent("compositionstart", { data: "" }));
  textarea.value = text;
  try {
    textarea.setSelectionRange(text.length, text.length);
  } catch {
    // happy-dom ignores selection ranges occasionally; irrelevant to the test.
  }
  textarea.dispatchEvent(new CompositionEvent("compositionupdate", { data: text }));
}

function endComposition(textarea: HTMLTextAreaElement, text: string) {
  textarea.dispatchEvent(new CompositionEvent("compositionend", { data: text }));
}

describe("real xterm CompositionHelper + WebKit fallback (Caps Lock mid-composition)", () => {
  it("does not leak the pinyin pre-edit when Caps Lock arrives as keyCode 57", async () => {
    const { textarea, emitted, cleanup } = setupTerminal();
    try {
      startComposition(textarea, "dock");
      await flush(10);
      expect(emitted).toEqual([]);

      // macOS WKWebView shape: key "Unidentified", empty code, keyCode 57.
      const { defaultPrevented } = dispatchKeydown(textarea, {
        key: "Unidentified",
        code: "",
        keyCode: 57,
        isComposing: true,
      });
      await flush(10);
      // No early commit and the OS Caps Lock toggle is not prevented.
      expect(emitted).toEqual([]);
      expect(defaultPrevented).toBe(false);
      // Composition is still active: xterm's textarea still holds the pre-edit.
      expect(textarea.value).toBe("dock");

      endComposition(textarea, "dock");
      await flush(20);
      // The genuine commit reaches the PTY exactly once — no "dockdock".
      expect(emitted).toEqual(["dock"]);
    } finally {
      cleanup();
    }
  });

  it("swallows any non-229 keydown mid-composition (Process caps lock, F1, Escape)", async () => {
    const { textarea, emitted, cleanup } = setupTerminal();
    try {
      startComposition(textarea, "dock");
      await flush(10);

      for (const shape of [
        { key: "Process", code: "", keyCode: 57 },
        { key: "CapsLock", code: "CapsLock", keyCode: 20 },
        { key: "F1", code: "F1", keyCode: 112 },
        { key: "Escape", code: "Escape", keyCode: 27 },
      ]) {
        const { defaultPrevented } = dispatchKeydown(textarea, { ...shape, isComposing: true });
        expect(defaultPrevented).toBe(false);
        await flush(10);
        expect(emitted).toEqual([]);
      }

      endComposition(textarea, "dock");
      await flush(20);
      expect(emitted).toEqual(["dock"]);
    } finally {
      cleanup();
    }
  });

  it("ignores the Caps Lock keyup after commit and allows normal typing afterwards", async () => {
    const { textarea, emitted, cleanup } = setupTerminal();
    try {
      startComposition(textarea, "dock");
      await flush(10);
      dispatchKeydown(textarea, { key: "Unidentified", code: "", keyCode: 57, isComposing: true });
      endComposition(textarea, "dock");
      // Caps Lock keyup arrives in the same task as the commit.
      textarea.dispatchEvent(
        new KeyboardEvent("keyup", { key: "Unidentified", code: "", bubbles: true, cancelable: true }),
      );
      await flush(20);
      expect(emitted).toEqual(["dock"]);

      // After the settle window a normal ASCII keydown + input emits once.
      await flush(120);
      dispatchKeydown(textarea, { key: "a", code: "KeyA", keyCode: 65 });
      const inputEvent = new InputEvent("input", {
        data: "a",
        inputType: "insertText",
        bubbles: true,
        composed: true,
      });
      textarea.dispatchEvent(inputEvent);
      await flush(10);
      expect(emitted).toEqual(["dock", "a"]);
    } finally {
      cleanup();
    }
  });
});
