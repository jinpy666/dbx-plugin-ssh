// @vitest-environment happy-dom
import { describe, expect, it } from "vitest";
import {
  decideSftpHotkey,
  decideSftpRowHotkey,
  defaultSftpHotkeys,
  isReservedSftpCombo,
  isTextEditingTarget,
  loadSftpHotkeys,
  matchSftpHotkey,
  persistSftpHotkeys,
  recordableSftpCombo,
  sanitizeSftpCombo,
  sanitizeSftpHotkeys,
  SFTP_HOTKEYS_KEY,
  type SftpHotkeyContext,
} from "./sftpHotkeys";

function ev(code: string, mods: { meta?: boolean; ctrl?: boolean; alt?: boolean; shift?: boolean } = {}) {
  return { code, metaKey: Boolean(mods.meta), ctrlKey: Boolean(mods.ctrl), altKey: Boolean(mods.alt), shiftKey: Boolean(mods.shift) };
}

const ctx = (patch: Partial<SftpHotkeyContext> = {}): SftpHotkeyContext => ({ canWrite: true, connected: true, selectionCount: 1, ...patch });

describe("sftp hotkey defaults", () => {
  it("binds F2/Delete/F5 as bare keys and platform-specific go-up/new-folder", () => {
    expect(defaultSftpHotkeys(false)).toEqual({ rename: ["F2"], delete: ["Delete"], refresh: ["F5"], "go-up": ["Alt+Up"], "new-folder": ["Ctrl+Shift+N"] });
    expect(defaultSftpHotkeys(true)["go-up"]).toEqual(["Meta+Up"]);
    expect(defaultSftpHotkeys(true)["new-folder"]).toEqual(["Meta+Shift+N"]);
  });
});

describe("sanitizeSftpCombo", () => {
  it("accepts allowlisted bare keys and canonicalises case", () => {
    expect(sanitizeSftpCombo("f5")).toBe("F5");
    expect(sanitizeSftpCombo("delete")).toBe("Delete");
    expect(sanitizeSftpCombo("INSERT")).toBe("Insert");
    expect(sanitizeSftpCombo("F24")).toBe("F24");
  });
  it("accepts modifier combos via the terminal canonicaliser", () => {
    expect(sanitizeSftpCombo("ctrl+shift+n")).toBe("Ctrl+Shift+N");
    expect(sanitizeSftpCombo("cmd+up")).toBe("Meta+Up");
  });
  it("rejects bare letters, bare Backspace, garbage and non-strings", () => {
    for (const bad of ["a", "Backspace", "Enter", "F25", "", "  ", "Ctrl+", 7, null, undefined]) expect(sanitizeSftpCombo(bad)).toBeNull();
  });
  it("rejects reserved clipboard/edit chords but not other Ctrl combos", () => {
    for (const reserved of ["Ctrl+C", "Meta+V", "Ctrl+Shift+X", "Meta+A", "Ctrl+Z"]) {
      expect(isReservedSftpCombo(reserved)).toBe(true);
      expect(sanitizeSftpCombo(reserved)).toBeNull();
    }
    expect(sanitizeSftpCombo("Ctrl+R")).toBe("Ctrl+R");
    expect(sanitizeSftpCombo("Alt+C")).toBe("Alt+C");
  });
});

describe("recordableSftpCombo", () => {
  it("records bare F-keys and Delete, rejects bare letters and reserved chords", () => {
    expect(recordableSftpCombo(ev("F5"))).toBe("F5");
    expect(recordableSftpCombo(ev("Delete"))).toBe("Delete");
    expect(recordableSftpCombo(ev("KeyN"))).toBeNull();
    expect(recordableSftpCombo(ev("KeyC", { ctrl: true }))).toBeNull();
    expect(recordableSftpCombo(ev("KeyN", { ctrl: true, shift: true }))).toBe("Ctrl+Shift+N");
  });
});

describe("sanitizeSftpHotkeys / persistence", () => {
  it("falls back to defaults for missing/invalid values and keeps explicit unbinding", () => {
    const next = sanitizeSftpHotkeys({ rename: [], delete: "nope", refresh: ["f6", "f6", "x"] }, false);
    expect(next.rename).toEqual([]);
    expect(next.delete).toEqual(["Delete"]);
    expect(next.refresh).toEqual(["F6"]);
    expect(next["go-up"]).toEqual(["Alt+Up"]);
  });
  it("round-trips through storage and tolerates corrupt blobs", () => {
    const written = new Map<string, string>();
    const bindings = { ...defaultSftpHotkeys(false), refresh: ["Ctrl+R"] };
    persistSftpHotkeys(bindings, { setItem: (k, v) => void written.set(k, v) });
    const storage = { getItem: (k: string) => written.get(k) ?? null };
    expect(loadSftpHotkeys(false, storage).refresh).toEqual(["Ctrl+R"]);
    expect(loadSftpHotkeys(false, { getItem: () => "{not json" })).toEqual(defaultSftpHotkeys(false));
    expect(loadSftpHotkeys(false, { getItem: () => { throw new Error("SecurityError"); } })).toEqual(defaultSftpHotkeys(false));
    expect(SFTP_HOTKEYS_KEY).toBe("ssh-sftp-hotkeys");
  });
});

describe("matchSftpHotkey", () => {
  it("prefers the earlier action when two actions share a combo", () => {
    const bindings = { ...defaultSftpHotkeys(false), refresh: ["F2"] };
    expect(matchSftpHotkey(bindings, "F2")).toBe("rename");
  });
});

describe("decideSftpHotkey (panel level)", () => {
  const b = defaultSftpHotkeys(false);
  it("renames exactly one selected entry with F2", () => {
    expect(decideSftpHotkey(ev("F2"), b, ctx({ selectionCount: 1 }))).toBe("rename");
    expect(decideSftpHotkey(ev("F2"), b, ctx({ selectionCount: 2 }))).toBeNull();
    expect(decideSftpHotkey(ev("F2"), b, ctx({ selectionCount: 0 }))).toBeNull();
  });
  it("routes Delete by selection size", () => {
    expect(decideSftpHotkey(ev("Delete"), b, ctx({ selectionCount: 1 }))).toBe("delete-single");
    expect(decideSftpHotkey(ev("Delete"), b, ctx({ selectionCount: 3 }))).toBe("delete-multi");
    expect(decideSftpHotkey(ev("Delete"), b, ctx({ selectionCount: 0 }))).toBeNull();
  });
  it("refreshes with F5 even on read-only connections, but not while loading", () => {
    expect(decideSftpHotkey(ev("F5"), b, ctx({ canWrite: false, selectionCount: 0 }))).toBe("refresh");
    expect(decideSftpHotkey(ev("F5"), b, ctx({ loading: true }))).toBeNull();
  });
  it("blocks write actions on read-only connections", () => {
    for (const code of ["F2", "Delete"]) expect(decideSftpHotkey(ev(code), b, ctx({ canWrite: false }))).toBeNull();
    expect(decideSftpHotkey(ev("KeyN", { ctrl: true, shift: true }), b, ctx({ canWrite: false }))).toBeNull();
    expect(decideSftpHotkey(ev("KeyN", { ctrl: true, shift: true }), b, ctx())).toBe("new-folder");
  });
  it("go-up is a no-op at the root", () => {
    expect(decideSftpHotkey(ev("ArrowUp", { alt: true }), b, ctx({ atRoot: false }))).toBe("go-up");
    expect(decideSftpHotkey(ev("ArrowUp", { alt: true }), b, ctx({ atRoot: true }))).toBeNull();
  });
  it("does nothing when disconnected, with extra modifiers, or for unbound keys", () => {
    expect(decideSftpHotkey(ev("F5"), b, ctx({ connected: false }))).toBeNull();
    expect(decideSftpHotkey(ev("F5", { shift: true }), b, ctx())).toBeNull();
    expect(decideSftpHotkey(ev("F5", { ctrl: true }), b, ctx())).toBeNull();
    expect(decideSftpHotkey(ev("KeyA"), b, ctx())).toBeNull();
    expect(decideSftpHotkey(ev("ShiftLeft", { shift: true }), b, ctx())).toBeNull();
  });
  it("honours custom bindings and unbinding", () => {
    const custom = { ...b, refresh: ["Ctrl+R"], rename: [] as string[] };
    expect(decideSftpHotkey(ev("KeyR", { ctrl: true }), custom, ctx())).toBe("refresh");
    expect(decideSftpHotkey(ev("F5"), custom, ctx())).toBeNull();
    expect(decideSftpHotkey(ev("F2"), custom, ctx())).toBeNull();
  });
});

describe("decideSftpRowHotkey (row level)", () => {
  const b = defaultSftpHotkeys(false);
  it("renames/deletes the focused row and leaves other actions to the panel", () => {
    expect(decideSftpRowHotkey(ev("F2"), b, true)).toBe("rename");
    expect(decideSftpRowHotkey(ev("Delete"), b, true)).toBe("delete");
    expect(decideSftpRowHotkey(ev("F5"), b, true)).toBeNull();
  });
  it("ignores everything on read-only connections", () => {
    expect(decideSftpRowHotkey(ev("F2"), b, false)).toBeNull();
    expect(decideSftpRowHotkey(ev("Delete"), b, false)).toBeNull();
  });
  it("follows custom bindings", () => {
    expect(decideSftpRowHotkey(ev("F6"), { ...b, rename: ["F6"] }, true)).toBe("rename");
    expect(decideSftpRowHotkey(ev("F2"), { ...b, rename: ["F6"] }, true)).toBeNull();
  });
});

describe("isTextEditingTarget", () => {
  it("treats inputs, textareas, selects and contenteditable regions as text editing", () => {
    for (const tag of ["input", "textarea", "select"]) expect(isTextEditingTarget(document.createElement(tag))).toBe(true);
    const editable = document.createElement("div");
    editable.setAttribute("contenteditable", "true");
    const inner = document.createElement("span");
    editable.appendChild(inner);
    document.body.appendChild(editable);
    expect(isTextEditingTarget(inner)).toBe(true);
    editable.remove();
  });
  it("lets buttons, rows and non-elements through", () => {
    expect(isTextEditingTarget(document.createElement("button"))).toBe(false);
    expect(isTextEditingTarget(document.createElement("div"))).toBe(false);
    expect(isTextEditingTarget(null)).toBe(false);
  });
});
