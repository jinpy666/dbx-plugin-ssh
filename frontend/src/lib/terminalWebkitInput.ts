import type { Terminal } from "@xterm/xterm";

/**
 * xterm.js still drops direct text commits on macOS when WKWebView/Safari (or
 * an IME in English mode) delivers `input` before a keyCode=229 `keydown`.
 * See xterm.js #5887, #6045 and #6144. This adapter owns only single-byte
 * printable text outside a real composition; every other input stays on
 * xterm's normal path.
 *
 * 部分逻辑参考 apolloqi123/dbx-plugin-remotex（MIT）：组合后的 80 ms 抑制窗口
 * （post-composition suppress window）。
 */

export type WebkitKeydownDecision = "pass" | "suppress";

export interface WebkitKeydownSample {
  key: string;
  code?: string;
  keyCode: number;
  ctrlKey: boolean;
  metaKey: boolean;
  altKey: boolean;
  isComposing: boolean;
  at: number;
}

export interface WebkitInputSample {
  data: string | null;
  inputType: string;
  isComposing: boolean;
  at: number;
}

export interface WebkitInputController {
  keydown(sample: WebkitKeydownSample): WebkitKeydownDecision;
  input(sample: WebkitInputSample): string | undefined;
  compositionStart(): void;
  compositionEnd(at: number): void;
  /**
   * Returns true when the adapter should suppress xterm's own input
   * processing (even if it doesn't emit data itself) to prevent
   * double-emission after a CJK IME commit.
   */
  shouldSuppressXtermInput(at: number): boolean;
  /** False until xterm's post-composition 0ms timer has had time to read the textarea. */
  isPastCompositionSettle(at: number): boolean;
}

const NORMAL_KEYDOWN_WINDOW_MS = 150;
const COMPOSITION_SETTLE_MS = 5;
/**
 * After compositionEnd, xterm.js emits the committed text through onData.
 * On macOS WKWebView the IME can also fire insertText input events for the
 * same characters within ~80 ms of the commit.  Suppressing those prevents
 * double-typing when switching from a CJK IME back to English mid-word.
 */
const POST_COMPOSITION_SUPPRESS_MS = 80;

function directText(value: string | null): string | undefined {
  if (!value) return undefined;
  const normalized = value.replace(/\u00a0/g, " ");
  return /^[\x20-\x7e]$/.test(normalized) ? normalized : undefined;
}

function directKey(sample: WebkitKeydownSample): string | undefined {
  if (sample.ctrlKey || sample.metaKey || sample.altKey || sample.isComposing) return undefined;
  return directText(sample.key);
}

/**
 * Caps Lock / Num Lock / Scroll Lock keydowns. xterm's CompositionHelper
 * cancels an active composition on any keydown it doesn't recognize (it only
 * special-cases keyCode 20/229 and the 16/17/18 modifiers). Some macOS builds
 * report CapsLock with keyCode 57 (the macOS virtual key code) or as
 * "Process" rather than keyCode 20, so the recognizer matches the
 * key name, code and keyCode. Without this, pressing Caps Lock mid-composition
 * synchronously finalizes the pinyin pre-edit and sends the unfinished text to
 * the PTY, then emits the real commit again on compositionend (premature +
 * duplicated input). Lock keys never produce terminal bytes, so keeping them
 * away from xterm is safe.
 */
function isLockKey(sample: Pick<WebkitKeydownSample, "key" | "keyCode"> & { code?: string }): boolean {
  return (
    sample.key === "CapsLock" ||
    sample.key === "NumLock" ||
    sample.key === "ScrollLock" ||
    sample.code === "CapsLock" ||
    sample.code === "NumLock" ||
    sample.code === "ScrollLock" ||
    sample.keyCode === 20 ||
    sample.keyCode === 144 ||
    sample.keyCode === 145 ||
    // WKWebView can report Caps Lock with its macOS virtual key code 57
    // instead of 20. DOM keyCode 57 is also the digit "9", so only treat it
    // as Caps Lock when the key is not the printable "9".
    (sample.keyCode === 57 && sample.key !== "9")
  );
}

/**
 * Pure modifier keydowns are ignored by xterm's CompositionHelper (it returns
 * early only for 16/17/18 — Shift/Ctrl/Alt), so those may pass. Meta/OS are
 * deliberately NOT in this list: xterm would finalize the composition on them.
 */
function isModifierKey(sample: WebkitKeydownSample): boolean {
  return (
    sample.keyCode === 16 ||
    sample.keyCode === 17 ||
    sample.keyCode === 18 ||
    sample.key === "Shift" ||
    sample.key === "Control" ||
    sample.key === "Alt"
  );
}

export function createWebkitInputController(): WebkitInputController {
  let composing = false;
  let compositionEndedAt = Number.NEGATIVE_INFINITY;
  let imeKeydownBeforeInput = false;
  let imeKeydownAfterInputExpected = false;
  let normalKeydown: { key: string; at: number } | undefined;
  /**
   * Track keyCode=229 keydowns that arrive DURING composition.  When
   * compositionEnd fires, xterm emits the committed text through onData,
   * but the IME may also fire insertText input events for the same ASCII
   * characters.  This flag lets us suppress those duplicates without
   * blocking legitimate fast typing after the switch.
   */
  let imeKeydownDuringComposition = false;

  function clearPendingKeys() {
    imeKeydownBeforeInput = false;
    imeKeydownAfterInputExpected = false;
    normalKeydown = undefined;
  }

  return {
    keydown(sample) {
      // Never let a lock key reach xterm while composing or during the
      // post-commit settle window: xterm would finalize the composition early
      // and re-emit the half-typed pre-edit alongside the real commit.
      if (isLockKey(sample) && (composing || sample.at - compositionEndedAt <= POST_COMPOSITION_SUPPRESS_MS)) {
        return "suppress";
      }
      // Any non-229, non-modifier keydown during an active composition must
      // not reach xterm: its CompositionHelper.keydown() synchronously calls
      // _finalizeComposition(false) on keydowns it doesn't recognize, sending
      // the uncommitted pinyin pre-edit to the PTY, and compositionend then
      // commits it again ("dock" -> "dockdock"). That happens for Caps Lock
      // in any key shape (Unidentified/Process, keyCode 57/20), but also for
      // F-keys, Esc, etc. Swallow it in capture phase without preventDefault.
      if (composing && sample.keyCode !== 229 && !isModifierKey(sample)) {
        return "suppress";
      }
      // Right after compositionEnd xterm's compositionend handler has a 0ms
      // timer that reads the textarea to emit the committed text. A keydown
      // in that window (e.g. Caps Lock's follow-up keydown) would cancel
      // _isSendingComposition and emit the pre-edit synchronously instead.
      if (!composing && sample.keyCode !== 229 && !isModifierKey(sample) && sample.at - compositionEndedAt <= COMPOSITION_SETTLE_MS) {
        return "suppress";
      }
      // keyCode=229 is always IME plumbing, even when the key name is
      // "Process"/"Unidentified" (multi-char commit) and isComposing is false
      // after compositionend. Letting it reach xterm arms
      // _handleAnyTextareaChanges, whose deferred textarea diff re-emits the
      // committed text — the source of "dockdock" after switching IMEs.
      if (sample.keyCode === 229) {
        if (sample.ctrlKey || sample.metaKey || sample.altKey) return "pass";
        if (composing) {
          imeKeydownDuringComposition = true;
          // During composition xterm's CompositionHelper ignores these too;
          // pass through to preserve existing composition semantics (xterm
          // won't start a textarea diff while composing).
          return "pass";
        }
        if (imeKeydownAfterInputExpected) imeKeydownAfterInputExpected = false;
        else imeKeydownBeforeInput = true;
        normalKeydown = undefined;
        return "suppress";
      }

      const key = directKey(sample);
      if (!key || composing) return "pass";

      // A normal keyboard event reaches xterm first and xterm emits it from
      // keydown. Remember it so the following DOM input event is not emitted
      // a second time by this fallback.
      imeKeydownAfterInputExpected = false;
      normalKeydown = { key, at: sample.at };
      return "pass";
    },

    input(sample) {
      const data = sample.inputType === "insertText" && !sample.isComposing ? directText(sample.data) : undefined;
      if (!data || composing) return undefined;

      // Short settle window right after compositionEnd: xterm may still be
      // flushing the textarea diff from the commit.
      if (sample.at - compositionEndedAt <= COMPOSITION_SETTLE_MS) return undefined;

      // Extended post-composition suppression, but ONLY when the input is
      // preceded by a keyCode=229 keydown that arrived during composition.
      // That pattern signals an IME commit whose text xterm already emitted
      // through onData — suppressing avoids double-typing when switching
      // from a CJK IME back to English mid-word.
      if (
        sample.at - compositionEndedAt <= POST_COMPOSITION_SUPPRESS_MS &&
        imeKeydownDuringComposition
      ) {
        imeKeydownBeforeInput = false;
        normalKeydown = undefined;
        return undefined;
      }

      if (imeKeydownBeforeInput) {
        imeKeydownBeforeInput = false;
        normalKeydown = undefined;
        return data;
      }

      if (normalKeydown && sample.at - normalKeydown.at <= NORMAL_KEYDOWN_WINDOW_MS && normalKeydown.key === data) {
        normalKeydown = undefined;
        return undefined;
      }

      // WKWebView/IME order: input arrives before its keyCode=229 keydown.
      // Emit now; the later keydown is suppressed by the branch above.
      normalKeydown = undefined;
      imeKeydownAfterInputExpected = true;
      return data;
    },

    compositionStart() {
      composing = true;
      clearPendingKeys();
      imeKeydownDuringComposition = false;
    },

    compositionEnd(at) {
      composing = false;
      compositionEndedAt = at;
      clearPendingKeys();
      // Keep imeKeydownDuringComposition alive so the input() handler can
      // see it during the POST_COMPOSITION_SUPPRESS_MS window.
    },

    shouldSuppressXtermInput(at) {
      if (composing) return true;
      return (
        at - compositionEndedAt <= POST_COMPOSITION_SUPPRESS_MS &&
        imeKeydownDuringComposition
      );
    },

    isPastCompositionSettle(at) {
      return at - compositionEndedAt > COMPOSITION_SETTLE_MS * 2;
    },
  };
}

/**
 * Public shape check for callers outside the adapter (xterm
 * customKeyEventHandler paths): same recognizer as the controller's keydown
 * gate. Lock keys never produce terminal bytes, so blocking them from xterm
 * while a composition is open is always safe.
 */
export function isLockKeyEvent(event: { key: string; code?: string; keyCode: number }): boolean {
  return isLockKey({ key: event.key, code: event.code, keyCode: event.keyCode });
}

export function isMacWebkitInputFallbackRequired(userAgent: string = navigator.userAgent): boolean {
  return /Macintosh|Mac OS X/i.test(userAgent);
}

export function installMacWebkitInputFallback(options: {
  terminal: Terminal;
  onData(data: string): void;
  userAgent?: string;
}): (() => void) | undefined {
  if (!isMacWebkitInputFallbackRequired(options.userAgent)) return undefined;
  if (options.terminal.options.screenReaderMode) return undefined;
  const element = options.terminal.element;
  const textarea = options.terminal.textarea;
  if (!element || !textarea) return undefined;

  const controller = createWebkitInputController();
  const targetsTextarea = (event: Event) => event.target === textarea;

  const onKeydown = (event: KeyboardEvent) => {
    if (!targetsTextarea(event)) return;
    if (options.terminal.options.screenReaderMode) return;
    const decision = controller.keydown({
      key: event.key,
      code: event.code,
      keyCode: event.keyCode,
      ctrlKey: event.ctrlKey,
      metaKey: event.metaKey,
      altKey: event.altKey,
      isComposing: event.isComposing,
      at: event.timeStamp,
    });
    if (decision === "suppress") event.stopImmediatePropagation();
  };

  const onInput = (event: InputEvent) => {
    if (!targetsTextarea(event)) return;
    if (options.terminal.options.screenReaderMode) return;
    const data = controller.input({
      data: event.data,
      inputType: event.inputType,
      isComposing: event.isComposing,
      at: event.timeStamp,
    });
    if (data !== undefined) {
      event.stopImmediatePropagation();
      // Stale direct commits would otherwise be rediscovered by a later
      // keyCode=229 textarea diff. Screen-reader mode skips this adapter above.
      textarea.value = "";
      options.onData(data);
      return;
    }
    // Even when the controller doesn't emit data, suppress xterm's own input
    // processing within the post-composition window.  xterm's composition
    // helper already emitted the committed text through onData; letting its
    // textarea diff fire again would cause double-typing.
    if (controller.shouldSuppressXtermInput(event.timeStamp)) {
      event.stopImmediatePropagation();
      // Never clear the textarea inside the settle window: xterm's
      // compositionend timer reads it asynchronously to emit the committed
      // text. Clear only stale text after that timer has run.
      if (!event.isComposing && controller.isPastCompositionSettle(event.timeStamp)) textarea.value = "";
    }
  };

  const onCompositionStart = (event: CompositionEvent) => {
    if (targetsTextarea(event)) controller.compositionStart();
  };
  const onCompositionEnd = (event: CompositionEvent) => {
    if (targetsTextarea(event)) controller.compositionEnd(event.timeStamp);
  };

  // The listeners live on xterm's ancestor in capture phase, so they run
  // before xterm's capture listeners on the hidden textarea.
  element.addEventListener("keydown", onKeydown, true);
  element.addEventListener("input", onInput as EventListener, true);
  element.addEventListener("compositionstart", onCompositionStart as EventListener, true);
  element.addEventListener("compositionend", onCompositionEnd as EventListener, true);

  return () => {
    element.removeEventListener("keydown", onKeydown, true);
    element.removeEventListener("input", onInput as EventListener, true);
    element.removeEventListener("compositionstart", onCompositionStart as EventListener, true);
    element.removeEventListener("compositionend", onCompositionEnd as EventListener, true);
  };
}
