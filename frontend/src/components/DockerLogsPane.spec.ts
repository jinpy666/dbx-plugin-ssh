// @vitest-environment happy-dom
// Docker 日志与容器终端页签的布局、切换竞态与主题跟随回归测试。
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { flushPromises, mount } from "@vue/test-utils";
import { defaultTerminalAppearanceState, persistTerminalAppearance, TERMINAL_APPEARANCE_KEY } from "../lib/terminalAppearance";
import { persistTerminalFontSize, TERMINAL_FONT_FAMILY_KEY, TERMINAL_FONT_SIZE_KEY } from "../lib/terminalFont";
import { pluginStore } from "../lib/pluginStore";

interface FakeTerminalRecord {
  options: Record<string, unknown>;
  unicode: { activeVersion: string };
  cols: number;
  rows: number;
  hostDisplayAtOpen: string;
  disposed: boolean;
  resetCount: number;
  fitCount: number;
}

const createdTerminals: FakeTerminalRecord[] = [];

vi.mock("@xterm/xterm", () => {
  class FakeTerminal {
    options: Record<string, unknown>;
    unicode = { activeVersion: "6" };
    cols = 80;
    rows = 24;
    parser = {
      registerOscHandler: () => ({ dispose: () => undefined }),
    };
    private record: FakeTerminalRecord;

    constructor(opts: Record<string, unknown> = {}) {
      this.options = { ...opts };
      this.record = {
        options: this.options,
        unicode: this.unicode,
        cols: this.cols,
        rows: this.rows,
        hostDisplayAtOpen: "",
        disposed: false,
        resetCount: 0,
        fitCount: 0,
      };
      createdTerminals.push(this.record);
    }

    loadAddon(addon: { attach?: (rec: FakeTerminalRecord) => void }): void {
      addon?.attach?.(this.record);
    }

    open(el: HTMLElement): void {
      this.record.hostDisplayAtOpen = el.style.display;
      const node = document.createElement("div");
      node.className = "xterm";
      el.appendChild(node);
    }

    onData(): { dispose(): void } {
      return { dispose: () => undefined };
    }

    onResize(): { dispose(): void } {
      return { dispose: () => undefined };
    }

    write(): void {}
    scrollToBottom(): void {}
    focus(): void {}

    reset(): void {
      this.record.resetCount += 1;
    }

    dispose(): void {
      this.record.disposed = true;
    }
  }
  return { Terminal: FakeTerminal };
});

vi.mock("@xterm/addon-fit", () => {
  class FakeFitAddon {
    private rec: FakeTerminalRecord | null = null;
    attach(rec: FakeTerminalRecord): void {
      this.rec = rec;
    }
    fit(): void {
      if (this.rec) this.rec.fitCount += 1;
    }
  }
  return { FitAddon: FakeFitAddon };
});

vi.mock("@xterm/addon-unicode11", () => {
  class FakeUnicode11Addon {}
  return { Unicode11Addon: FakeUnicode11Addon };
});

import DockerLogsPane from "./DockerLogsPane.vue";
import DockerTerminalPane from "./DockerTerminalPane.vue";

const t = (key: string) => key;

beforeEach(() => {
  createdTerminals.length = 0;
  document.documentElement.removeAttribute("data-dbx-theme");
  document.documentElement.removeAttribute("data-theme");
  document.documentElement.removeAttribute("style");
  pluginStore.removeItem(TERMINAL_APPEARANCE_KEY);
  pluginStore.removeItem(TERMINAL_FONT_FAMILY_KEY);
  pluginStore.removeItem(TERMINAL_FONT_SIZE_KEY);
});

afterEach(() => {
  vi.unstubAllGlobals();
  document.body.innerHTML = "";
});

describe("DockerLogsPane layout & tab switching", () => {
  it("opens xterm with convertEol=true only after host leaves display:none, and survives rapid tab switches", async () => {
    let resolveStop: (() => void) | undefined;
    vi.stubGlobal("dbxPlugin", {
      invoke: (method: string) => {
        if (method === "docker/logs/stream/start") return Promise.resolve({ streamId: "s-1" });
        if (method === "docker/logs/stream/stop") {
          return new Promise<Record<string, unknown>>((resolve) => {
            resolveStop = () => resolve({});
          });
        }
        return Promise.resolve({});
      },
      onEvent: () => () => undefined,
      onBinary: () => () => undefined,
    });

    const wrapper = mount(DockerLogsPane, {
      attachTo: document.body,
      props: {
        t,
        active: true,
        target: { id: "c1", name: "web" },
        text: "snapshot",
        meta: { image: "nginx:latest", status: "Up 1m" },
        busy: false,
        error: "",
        tail: "200",
        streamBase: { target: "local" },
      },
    });
    await flushPromises();

    expect(createdTerminals).toHaveLength(1);
    expect(createdTerminals[0]!.options.convertEol).toBe(true);
    expect(createdTerminals[0]!.hostDisplayAtOpen).not.toBe("none");

    // 切走再立即切回（stop RPC 尚未完成）：旧 stop 落定后绝不能把新打开的终端拆掉。
    await wrapper.setProps({ active: false });
    await wrapper.setProps({ active: true });
    await flushPromises();
    resolveStop?.();
    await flushPromises();

    expect(createdTerminals).toHaveLength(2);
    expect(createdTerminals[0]!.disposed).toBe(true);
    expect(createdTerminals[1]!.disposed).toBe(false);
    expect(createdTerminals[1]!.hostDisplayAtOpen).not.toBe("none");
    expect((wrapper.find(".docker-logs-term").element as HTMLElement).style.display).not.toBe("none");

    wrapper.unmount();
  });
});

describe("DockerTerminalPane & DockerLogsPane live theme sync", () => {
  it("updates terminal theme and host background on DBX theme switch and plugin scheme/font change", async () => {
    vi.stubGlobal("dbxPlugin", {
      invoke: (method: string) => {
        if (method === "docker/terminal/open") return Promise.resolve({ terminalId: "t-1" });
        return Promise.resolve({});
      },
      onEvent: () => () => undefined,
      onBinary: () => () => undefined,
      sendBinary: () => Promise.resolve(),
    });

    document.documentElement.dataset.dbxTheme = "dark";
    const wrapper = mount(DockerTerminalPane, {
      attachTo: document.body,
      props: {
        t,
        target: { id: "c1", name: "web" },
        params: () => ({ target: "local" }),
        active: true,
      },
    });
    await flushPromises();

    const term = createdTerminals[0]!;
    const hostEl = wrapper.find(".docker-terminal-host").element as HTMLElement;
    expect((term.options.theme as { background: string }).background).toBe("rgb(19 20 22)");
    expect(hostEl.style.getPropertyValue("--ssh-terminal-background")).toBe("rgb(19 20 22)");

    // 1) DBX 宿主切换到浅色主题（data-dbx-theme="light"）：容器终端配色立即跟随。
    document.documentElement.setAttribute("data-dbx-theme", "light");
    await flushPromises();
    expect((term.options.theme as { background: string }).background).toBe("rgb(255 255 255)");
    expect(hostEl.style.getPropertyValue("--ssh-terminal-background")).toBe("rgb(255 255 255)");

    // 2) 插件终端启用 Dracula 暗色方案 + 字号 16：切回深色并写穿 pluginStore 后实时生效。
    document.documentElement.setAttribute("data-dbx-theme", "dark");
    const state = defaultTerminalAppearanceState();
    persistTerminalAppearance({
      ...state,
      settings: { ...state.settings, schemeSource: "custom", darkSchemeId: "dracula", backgroundSource: "scheme" },
    });
    persistTerminalFontSize(16);
    await flushPromises();

    expect((term.options.theme as { background: string }).background).toBe("#1e1f29");
    expect(hostEl.style.getPropertyValue("--ssh-terminal-background")).toBe("#1e1f29");
    expect(term.options.fontSize).toBe(16);

    wrapper.unmount();
  });
});
