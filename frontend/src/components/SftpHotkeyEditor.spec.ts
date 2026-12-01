// @vitest-environment happy-dom
import { afterEach, describe, expect, it } from "vitest";
import { nextTick } from "vue";
import { mount, type VueWrapper } from "@vue/test-utils";
import SftpHotkeyEditor from "./SftpHotkeyEditor.vue";
import { useSftpHotkeys } from "../composables/useSftpHotkeys";
import { defaultSftpHotkeys, SFTP_HOTKEY_ACTIONS, type SftpHotkeyBindings } from "../lib/sftpHotkeys";

// 绑定表权威态在 useSftpHotkeys 单例：断言口径 = 单例当前值（即 App 面板派发读到的值）。

function translator(key: string, values?: Record<string, string | number>): string {
  return values?.name ? `${key}<${values.name}>` : key;
}

let wrapper: VueWrapper | undefined;
afterEach(() => {
  wrapper?.unmount();
  wrapper = undefined;
});

function factory(bindings: SftpHotkeyBindings = defaultSftpHotkeys(useSftpHotkeys().applePlatform)) {
  useSftpHotkeys().update(bindings);
  wrapper = mount(SftpHotkeyEditor, { props: { t: translator }, attachTo: document.body });
  return wrapper;
}

/** 单例当前值：每次变更都经 update() 落入，等价于「上抛的整表」。 */
function current(): SftpHotkeyBindings {
  return useSftpHotkeys().sftpHotkeys.value;
}

function row(actionId: string) {
  const found = wrapper!.find(`.sftp-hotkey-row[data-action="${actionId}"]`);
  if (!found.exists()) throw new Error(`row not found: ${actionId}`);
  return found;
}

async function press(code: string, options: { meta?: boolean; ctrl?: boolean; alt?: boolean; shift?: boolean; key?: string } = {}) {
  window.dispatchEvent(
    new KeyboardEvent("keydown", {
      code,
      key: options.key ?? code,
      metaKey: Boolean(options.meta),
      ctrlKey: Boolean(options.ctrl),
      altKey: Boolean(options.alt),
      shiftKey: Boolean(options.shift),
      bubbles: true,
      cancelable: true,
    }),
  );
  await nextTick();
}

describe("SftpHotkeyEditor", () => {
  it("renders every action with its default combo", () => {
    factory();
    expect(wrapper!.findAll(".sftp-hotkey-row")).toHaveLength(SFTP_HOTKEY_ACTIONS.length);
    expect(row("rename").text()).toContain("F2");
    expect(row("refresh").text()).toContain("F5");
    expect(row("go-up").text()).toContain("Alt+Up");
  });

  it("records a bare F-key for refresh and persists the whole table", async () => {
    factory();
    await row("refresh").find(".sftp-hotkey-chip").trigger("click");
    expect(row("refresh").find(".sftp-hotkey-chip").classes()).toContain("recording");
    await press("F6");
    const next = current();
    expect(next.refresh).toEqual(["F6"]);
    expect(next.rename).toEqual(["F2"]);
  });

  it("rejects bare letters and reserved chords, staying in recording mode", async () => {
    factory();
    await row("refresh").find(".sftp-hotkey-chip").trigger("click");
    await press("KeyR", { key: "r" });
    expect(current()).toEqual(defaultSftpHotkeys(false));
    expect(wrapper!.text()).toContain("sftpHotkeys.invalidCombo");
    await press("KeyC", { ctrl: true, key: "c" });
    expect(current()).toEqual(defaultSftpHotkeys(false));
    await press("KeyR", { ctrl: true, key: "r" });
    expect(current().refresh).toEqual(["Ctrl+R"]);
  });

  it("ignores a lone modifier and cancels on Escape", async () => {
    factory();
    await row("delete").find(".sftp-hotkey-chip").trigger("click");
    await press("ShiftLeft", { shift: true, key: "Shift" });
    expect(row("delete").find(".sftp-hotkey-chip").classes()).toContain("recording");
    await press("Escape", { key: "Escape" });
    expect(current()).toEqual(defaultSftpHotkeys(false));
    expect(row("delete").find(".sftp-hotkey-chip").classes()).not.toContain("recording");
  });

  it("unbinds, resets one action and resets all", async () => {
    factory({ ...defaultSftpHotkeys(false), rename: ["F2"], refresh: ["F7"] });
    await row("rename").find(".sftp-hotkey-remove").trigger("click");
    expect(current().rename).toEqual([]);
    await row("refresh").find(".sftp-hotkey-reset").trigger("click");
    expect(current().refresh).toEqual(["F5"]);
    await wrapper!.find(".sftp-hotkey-toolbar .link-button").trigger("click");
    expect(current()).toEqual(defaultSftpHotkeys(false));
  });

  it("marks a combo shared by two actions as a conflict without blocking", () => {
    factory({ ...defaultSftpHotkeys(false), refresh: ["F2"] });
    const chip = row("refresh").find(".sftp-hotkey-chip");
    expect(chip.classes()).toContain("conflict");
    expect(chip.attributes("title")).toBe("terminalHotkeys.conflict<sftpHotkeys.actionRename>");
  });

  it("caps bindings per action at three", () => {
    factory({ ...defaultSftpHotkeys(false), refresh: ["F5", "F6", "F7"] });
    expect(row("refresh").find(".sftp-hotkey-add").exists()).toBe(false);
  });
});
