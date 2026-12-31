// @vitest-environment happy-dom
// SettingsDialog 组件测试（#137 跟进）：会话级门控的三态行为——
//   1. 本地终端（无 sessionId）：不拉 ssh/settings/get、不出「加载失败」横幅、
//      sudo/智能体会话级分类从导航隐藏（原先渲染为可编辑却永不可保存的死 UI）。
//   2. SSH 会话：ssh/settings/get 携 sessionId + revealSecrets 拉取，导航 11 项。
// 设置壳是 reka Dialog：内容 portal 到 document.body，直接查询 body DOM
// （wrapper.find 看不到 portal 内容），与 FolderPickerDialog.spec 同法。
import { afterEach, describe, expect, it, vi } from "vitest";
import { flushPromises, mount } from "@vue/test-utils";
import SettingsDialog from "./SettingsDialog.vue";
import { pluginStore } from "../lib/pluginStore";
import { workbenchMessage } from "../lib/i18n";
import { TERMINAL_BEHAVIOR_DEFAULTS } from "../lib/terminalBehavior";
import { ACTION_IDS, type TerminalHotkeyBindings } from "../lib/terminalHotkeys";
import { ACTION_LINK_SETTINGS_DEFAULTS } from "../lib/actionLinksMatcher";
import { DEFAULT_TERMINAL_APPEARANCE_SETTINGS } from "../lib/terminalAppearance";
import { GUTTER_TIMESTAMP_DEFAULT_FORMAT } from "../lib/terminalGutter";
import { TOOLBAR_HIDDEN_DEFAULTS } from "../lib/toolbarVisibility";

const t = (key: string, values?: Record<string, string | number>) => workbenchMessage("zh-CN", key, values);

/** revealSecrets 预填形状的最小合法 SshSettings（字段见 lib/settingsModel.ts）。 */
const SSH_SETTINGS_META = {
  quickSudo: false,
  sudoUsePty: false,
  sudoPasswordSet: false,
  totpConfigured: false,
  authFlowMode: "password_then_otp",
  passwordPromptHint: "",
  totpPromptHint: "",
  sudoPassword: "",
  totpSecret: "",
  quickSudoProfileId: "",
  agentTerminalMode: "off",
  rememberedCommands: [],
};

/**
 * 宽容 mock：ssh/settings/get 按 meta 决定成功/失败；列表类方法按各自载荷
 * 形状返回空表（赋值端如 `sudoProfiles.value = result.profiles` 无 `?? []`，
 * 返回 {} 会把 undefined 写进 ref 再炸渲染）；其余 local/preferences/* 读写
 * 返回空对象（组件按默认值分支处理）。
 */
function installInvoke(meta: Record<string, unknown> | null) {
  const invoke = vi.fn(async (method: string, _params?: Record<string, unknown>) => {
    if (method === "ssh/settings/get") {
      if (meta === null) throw new Error("settings get failed (mock)");
      return meta;
    }
    // 主保存链会把 ssh/settings/set 的返回值写回 settingsMeta；回同样的 meta，
    // 避免后续渲染读到空对象（#241 保存用例会真的点主保存按钮）。
    if (method === "ssh/settings/set") return meta ?? {};
    if (method === "sudo/profiles/list") return { profiles: [] };
    if (method === "ssh/knownHosts/list") return { entries: [] };
    if (method === "keys/discover") return { keys: [] };
    if (method === "local/shells/list") return { shells: [] };
    if (method === "mcp/settings/get") {
      // 与 sidecar 默认一致：读取上限 256 KiB（亚 MiB）。回填必须显示 0.25
      // 而不是 0，否则整段 MCP 表单会一直校验失败（#241 回归）。
      return {
        maxReadBytes: 256 * 1024,
        maxUploadBytes: 16 * 1024 * 1024,
        maxDownloadBytes: 256 * 1024 * 1024,
        execPermissionMode: "autonomous",
        connectionScope: [],
      };
    }
    return {};
  });
  (window as unknown as { dbxPlugin: unknown }).dbxPlugin = { invoke };
  return invoke;
}

const hotkeyBindings = Object.fromEntries(ACTION_IDS.map((id) => [id, []])) as unknown as TerminalHotkeyBindings;

function mountSettings(sessionId?: string, transferPrefsOverrides: Record<string, unknown> = {}) {
  return mount(SettingsDialog, {
    attachTo: document.body,
    props: {
      open: false,
      ghostTabAccept: false,
      aiSettings: { search: true, fix: false, assist: true, agentMode: false, fixConsent: false },
      aiBridgeReady: false,
      promptHintsEnabled: true,
      flagHintEnabled: true,
      profilesOpen: false,
      sessionId,
      terminalFontSize: 14,
      hostFontSize: 14,
      hostFontFamily: "monospace",
      localDownloadDir: "/tmp",
      localCanSave: true,
      webglEnabled: false,
      localShell: "/bin/zsh",
      terminalBehavior: { ...TERMINAL_BEHAVIOR_DEFAULTS },
      paneDirection: "auto",
      toolbarVisibility: { ...TOOLBAR_HIDDEN_DEFAULTS },
      terminalHotkeys: hotkeyBindings,
      applePlatform: false,
      actionLinks: { ...ACTION_LINK_SETTINGS_DEFAULTS, matchers: { ...ACTION_LINK_SETTINGS_DEFAULTS.matchers } },
      gutter: { showLineNumbers: true, showTimestamps: false, timestampFormat: GUTTER_TIMESTAMP_DEFAULT_FORMAT },
      ctxSearchEngines: "",
      wallpaperEnabled: false,
      wallpaperOpacity: 50,
      wallpaperSessionOnly: false,
      appearance: {
        settings: { ...DEFAULT_TERMINAL_APPEARANCE_SETTINGS },
        font: { family: null, size: null },
        customSchemes: [],
        customThemes: [],
      },
      customThemes: [],
      activeThemeId: null,
      hostTheme: {
        background: "#000000",
        foreground: "#ffffff",
        cursor: "#ffffff",
        cursorAccent: "#000000",
        selectionBackground: "#264f78",
      },
      hostColorScheme: "dark",
      downloadPrefs: {
        loadDir: () => "",
        loadUseDefault: () => true,
        loadConflict: () => "rename",
        persistDir: () => {},
        persistUseDefault: () => {},
        persistConflict: () => {},
      },
      transferPrefs: {
        loadConcurrency: () => 3,
        loadDuplicatePolicy: () => "rename",
        persistConcurrency: () => {},
        persistDuplicatePolicy: () => {},
        loadMaxActive: () => 4,
        loadCompatMode: () => false,
        loadNameEncoding: () => "auto",
        persistMaxActive: () => {},
        persistCompatMode: () => {},
        persistNameEncoding: () => {},
        loadDownloadLimit: () => 0,
        persistDownloadLimit: () => {},
        loadCompressMode: () => "auto",
        loadCompressThreshold: () => 100,
        persistCompressMode: () => {},
        persistCompressThreshold: () => {},
        loadDoubleClickAction: () => "preview",
        persistDoubleClickAction: () => {},
        ...transferPrefsOverrides,
      },
      editorPrefs: {
        loadConfig: () => ({ associations: [], customEditors: [], uploadPolicy: "auto" as const }),
        persistConfig: () => undefined,
        loadEditors: () => [],
        reloadEditors: async () => [],
      },
      suggestionPrefs: {
        loadEnabled: () => true,
        loadMinChars: () => 2,
        loadMaxChars: () => 100,
        persistEnabled: () => {},
        persistMinChars: () => {},
        persistMaxChars: () => {},
      },
      highlightRules: [],
      highlightSaving: false,
      highlightDisplayMode: "bg",
      quickCommands: [],
      quickSaving: false,
      quickImporting: false,
      t,
    },
  });
}

async function openDialog(wrapper: ReturnType<typeof mountSettings>) {
  // open 的 watch 非 immediate：false→true 触发 reloadSettings，断言才非空洞。
  await wrapper.setProps({ open: true });
  await flushPromises();
}

const navLabels = () =>
  [...document.body.querySelectorAll<HTMLElement>(".settings-nav-item")].map((el) => (el.textContent ?? "").trim());

afterEach(() => {
  vi.restoreAllMocks();
  document.body.innerHTML = "";
});

describe("SettingsDialog 会话级门控", () => {
  it("本地终端：跳过 ssh/settings/get、不出失败横幅、sudo/智能体分类隐藏", async () => {
    const invoke = installInvoke(null);
    const wrapper = mountSettings(undefined);
    await openDialog(wrapper);

    const methods = invoke.mock.calls.map((call) => call[0]);
    expect(methods, "本地终端不得拉取会话级设置").not.toContain("ssh/settings/get");
    // 加载失败横幅是带 role="alert" 的 div；.task-error 还有别处行内校验在用。
    expect(document.body.querySelector('div.task-error[role="alert"]'), "不出「SSH 设置加载失败」横幅").toBeNull();

    const nav = navLabels();
    // 2026-10 反馈迭代：命令建议（suggestions）从终端分栏拆出独立成栏。
    // AI 助手（Warp AI 对齐批）为全局分类后本地导航 11 项。
    expect(nav).toHaveLength(11);
    // 命令建议是全局分类（本地终端同样可用）；sudo/智能体才是会话级隐藏。
    expect(nav).toContain(workbenchMessage("zh-CN", "settingsNav.suggestions"));
    for (const labelKey of ["settingsNav.sudo", "agentTerminalSection"]) {
      expect(nav).not.toContain(workbenchMessage("zh-CN", labelKey));
    }
    wrapper.unmount();
  });

  it("SSH 会话：携带 sessionId + revealSecrets 拉取，导航 13 项含 sudo/智能体", async () => {
    const invoke = installInvoke(SSH_SETTINGS_META);
    const wrapper = mountSettings("sess-1");
    await openDialog(wrapper);

    const getCalls = invoke.mock.calls.filter(([method]) => method === "ssh/settings/get");
    expect(getCalls, "会话级设置恰好拉取一次").toHaveLength(1);
    expect(getCalls[0]![1]).toMatchObject({ sessionId: "sess-1", revealSecrets: true });

    const nav = navLabels();
    // 同上：命令建议独立成栏 + AI 助手（Warp AI 对齐批）后 SSH 会话导航 13 项。
    expect(nav).toHaveLength(13);
    for (const labelKey of ["settingsNav.suggestions", "settingsNav.sudo", "agentTerminalSection"]) {
      expect(nav).toContain(workbenchMessage("zh-CN", labelKey));
    }
    wrapper.unmount();
  });
});

describe("SettingsDialog 字体控件回显（#219）", () => {
  afterEach(() => {
    pluginStore.removeItem("ssh-terminal-font-family");
    pluginStore.removeItem("ssh-terminal-font-size");
  });

  const customInput = () =>
    [...document.body.querySelectorAll<HTMLInputElement>("input")].find((el) =>
      (el.placeholder || "").includes("Fira Code"),
    );
  const sizeInput = () =>
    [...document.body.querySelectorAll<HTMLInputElement>("input")].find(
      (el) => el.type === "number" && el.closest("label")?.querySelector("span")?.textContent === t("terminalFont.size"),
    );

  it("开窗按持久化覆盖态回显字体；字号草稿跟随生效字号而非 setup 时刻", async () => {
    // 直接经 pluginStore 种子：store 水合是异步的（等宿主 init），直写
    // localStorage 会因缓存未水合而读不到。
    pluginStore.setItem("ssh-terminal-font-family", "Maple Mono NF");
    pluginStore.setItem("ssh-terminal-font-size", "14");
    installInvoke(null);
    const wrapper = mountSettings(undefined);
    // 弹窗常驻挂载：setup 时刻的字号是宿主基准（13），外部链路（Ctrl+滚轮/
    // 主题落地）随后把生效字号推到 14——开窗回显必须读到 14 而非陈旧草稿。
    await wrapper.setProps({ terminalFontSize: 14, open: true });
    await flushPromises();
    expect(customInput()?.value).toBe("Maple Mono NF");
    expect(sizeInput()?.value).toBe("14");
    wrapper.unmount();
  });

  it("恢复默认后字体控件立即回显跟随宿主（不再残留旧自定义字体）", async () => {
    pluginStore.setItem("ssh-terminal-font-family", "Maple Mono NF");
    installInvoke(null);
    const wrapper = mountSettings(undefined);
    await openDialog(wrapper);
    expect(customInput()?.value).toBe("Maple Mono NF");
    const reset = [...document.body.querySelectorAll<HTMLButtonElement>("button")].find((b) =>
      b.textContent?.includes(t("terminalAppearance.reset")),
    );
    expect(reset).toBeTruthy();
    reset!.click();
    await flushPromises();
    const emittedThemes = wrapper.emitted("apply-theme");
    expect(emittedThemes?.length).toBeGreaterThan(0);
    // 跟随宿主预设 font 为 null：自定义输入框折叠（choice 回跟随宿主）。
    expect(customInput()).toBeUndefined();
    wrapper.unmount();
  });

  it("弹窗开着时字号 prop 变化，字号草稿跟随生效值", async () => {
    installInvoke(null);
    const wrapper = mountSettings(undefined);
    await openDialog(wrapper);
    await wrapper.setProps({ terminalFontSize: 16 });
    await flushPromises();
    expect(sizeInput()?.value).toBe("16");
    wrapper.unmount();
  });
});

// #241：MCP 尺寸面板的保存回归。此前读取上限默认 256 KiB 被四舍五入显示成
// 0，表单因此永远非法，saveMcpSettings 静默跳过但主保存仍提示「已保存」。
describe("SettingsDialog MCP 尺寸保存（#241）", () => {
  const mcpInput = (label: string) =>
    [...document.body.querySelectorAll<HTMLLabelElement>(".settings-field")]
      .find((el) => (el.querySelector("span")?.textContent ?? "").trim() === label)
      ?.querySelector<HTMLInputElement>("input");

  const clickMainSave = async () => {
    const button = [...document.body.querySelectorAll<HTMLButtonElement>("footer button.primary-button")]
      .find((el) => (el.textContent ?? "").trim() === t("settingsSave"));
    expect(button, "底部主保存按钮").toBeTruthy();
    button!.click();
    await flushPromises();
  };

  it("读取上限按默认 256 KiB 回填为 0.25，主保存提交原始字节数", async () => {
    const invoke = installInvoke(SSH_SETTINGS_META);
    const wrapper = mountSettings("sess-1");
    await openDialog(wrapper);

    expect(mcpInput(t("mcpLimits.read"))?.value).toBe("0.25");
    await clickMainSave();

    const setCall = invoke.mock.calls.find(([method]) => method === "mcp/settings/set");
    expect(setCall?.[1]).toMatchObject({
      maxReadBytes: 256 * 1024,
      maxUploadBytes: 16 * 1024 * 1024,
      maxDownloadBytes: 256 * 1024 * 1024,
    });
    expect(wrapper.emitted("error")).toBeUndefined();
    wrapper.unmount();
  });

  it("读取上限超过 sidecar 上限时不再假报成功，也不提交", async () => {
    const invoke = installInvoke(SSH_SETTINGS_META);
    const wrapper = mountSettings("sess-1");
    await openDialog(wrapper);

    const read = mcpInput(t("mcpLimits.read"))!;
    read.value = "1024";
    read.dispatchEvent(new Event("input"));
    await flushPromises();
    await clickMainSave();

    expect(invoke.mock.calls.some(([method]) => method === "mcp/settings/set")).toBe(false);
    expect(wrapper.emitted("error")?.[0]).toEqual([t("mcpLimits.skipped")]);
    wrapper.unmount();
  });
});

// 「文件浏览」小节（传输/下载分类）：双击文件行为偏好（预览/编辑，默认预览）。
// 草稿从 transferPrefs 适配器读入，主保存写穿 persistDoubleClickAction；
// 面板为 v-show 渲染，无需切换分类即可断言（与 MCP 用例同法查 body DOM）。
describe("SettingsDialog 文件浏览（双击行为）", () => {
  interface RadioOverride { value: string; checked: boolean }

  const doubleClickRadios = (): RadioOverride[] =>
    [...document.body.querySelectorAll<HTMLLabelElement>(".settings-field.settings-radio-row")]
      .filter((el) => el.querySelector<HTMLInputElement>('input[type="radio"]')?.name === "sftp-double-click-action")
      .map((el) => ({
        value: el.querySelector<HTMLInputElement>('input[type="radio"]')!.value,
        checked: el.querySelector<HTMLInputElement>('input[type="radio"]')!.checked,
      }));

  const radioByLabel = (label: string) =>
    [...document.body.querySelectorAll<HTMLLabelElement>(".settings-field.settings-radio-row")]
      .find((el) => (el.querySelector("span")?.textContent ?? "").trim() === label)
      ?.querySelector<HTMLInputElement>('input[type="radio"]');

  const clickMainSave = async (wrapper: ReturnType<typeof mountSettings>) => {
    const button = [...document.body.querySelectorAll<HTMLButtonElement>("footer button.primary-button")]
      .find((el) => (el.textContent ?? "").trim() === t("settingsSave"));
    expect(button, "底部主保存按钮").toBeTruthy();
    button!.click();
    await flushPromises();
  };

  it("默认勾选「预览」，渲染预览/编辑/外部编辑器三个选项", async () => {
    const wrapper = mountSettings("sess-1", { loadDoubleClickAction: () => "preview", persistDoubleClickAction: () => {} });
    await openDialog(wrapper);
    const radios = doubleClickRadios();
    expect(radios.map((r) => r.value)).toEqual(["preview", "edit", "external"]);
    expect(radios.find((r) => r.value === "preview")?.checked).toBe(true);
    expect(radios.find((r) => r.value === "edit")?.checked).toBe(false);
    expect(radios.find((r) => r.value === "external")?.checked).toBe(false);
    wrapper.unmount();
  });

  it("草稿从适配器读入（edit 勾选编辑），主保存写穿 persistDoubleClickAction", async () => {
    const persistDoubleClickAction = vi.fn();
    const wrapper = mountSettings("sess-1", { loadDoubleClickAction: () => "edit", persistDoubleClickAction });
    await openDialog(wrapper);
    expect(doubleClickRadios().find((r) => r.value === "edit")?.checked).toBe(true);

    const previewRadio = radioByLabel(t("fileBrowse.doubleClick.preview"))!;
    previewRadio.checked = true;
    previewRadio.dispatchEvent(new Event("change"));
    await flushPromises();
    await clickMainSave(wrapper);

    expect(persistDoubleClickAction).toHaveBeenCalledWith("preview");
    wrapper.unmount();
  });
});

describe("SettingsDialog Ctrl+F 发送到远端（issue #332）", () => {
  // Switch 行内第一个 span 是 SwitchThumb 的内部节点（空文本），不能套用
  // input 行的 `querySelector("span")` 单 span 取文本，需全量扫描行内 span。
  const ctrlFRow = () =>
    [...document.body.querySelectorAll<HTMLLabelElement>(".settings-field.settings-switch-row")]
      .find((el) => [...el.querySelectorAll("span")].some((s) => (s.textContent ?? "").trim() === t("terminalGhost.ctrlFPassthrough")));

  it("回显 prop 并在切换时上抛 update:ctrlFPassthrough", async () => {
    installInvoke(null);
    const wrapper = mountSettings(undefined);
    await openDialog(wrapper);

    const row = ctrlFRow();
    expect(row, "Ctrl+F 开关行存在").toBeTruthy();
    const toggle = row!.querySelector<HTMLButtonElement>('button[role="switch"]')!;
    expect(toggle.getAttribute("aria-checked")).toBe("false");

    toggle.click();
    await flushPromises();
    expect(wrapper.emitted("update:ctrlFPassthrough")?.[0]).toEqual([true]);

    await wrapper.setProps({ ctrlFPassthrough: true });
    await flushPromises();
    expect(ctrlFRow()!.querySelector('button[role="switch"]')!.getAttribute("aria-checked")).toBe("true");
    wrapper.unmount();
  });

  it("开启后按键说明不再列出 Ctrl+F", async () => {
    installInvoke(null);
    const wrapper = mountSettings(undefined);
    await openDialog(wrapper);
    const notes = () => [...document.body.querySelectorAll<HTMLElement>("p.settings-note")].map((el) => (el.textContent ?? "").trim());

    expect(notes()).toContain(t("terminalGhost.keysSummary"));
    await wrapper.setProps({ ctrlFPassthrough: true });
    await flushPromises();
    expect(notes()).toContain(t("terminalGhost.keysSummaryNoCtrlF"));
    expect(notes()).not.toContain(t("terminalGhost.keysSummary"));
    wrapper.unmount();
  });
});

// 设置分类检索（新特性）：导航顶部搜索框按本地化分类名/id/labelKey 过滤，
// 空白分词 AND、保持导航原序；输入即切到首个命中分类，清空不改当前分类。
// 纯函数语义在 lib/settingsSearch.spec.ts；这里锁定与导航/会话级门控的联动。
describe("SettingsDialog 设置分类检索", () => {
  function typeQuery(value: string) {
    const input = document.body.querySelector<HTMLInputElement>("[data-test='settings-nav-search']")!;
    input.value = value;
    input.dispatchEvent(new Event("input", { bubbles: true }));
  }

  const activeNavLabel = () =>
    document.body.querySelector(".settings-nav-item[data-state='active']")?.textContent?.trim() ?? null;

  it("filters the nav by id, switches to the first hit, and restores on clear", async () => {
    installInvoke(SSH_SETTINGS_META);
    const wrapper = mountSettings("sess-1");
    await openDialog(wrapper);

    const allLabels = navLabels();
    expect(allLabels).toHaveLength(13);
    const before = activeNavLabel();

    // 分类 id 命中：只有 MCP 服务的 labelKey 含 "mcp"。
    typeQuery("mcp");
    await flushPromises();
    expect(navLabels()).toHaveLength(1);
    expect(navLabels()[0]).toContain("MCP");
    // 命中唯一分类后自动切过去。
    expect(activeNavLabel()).toBe(navLabels()[0]);
    expect(activeNavLabel()).not.toBe(before);

    // 清空：导航恢复原序，当前分类保持（不跳回原分类）。
    document.body.querySelector<HTMLButtonElement>("[data-test='settings-nav-search-clear']")!.click();
    await flushPromises();
    expect(navLabels()).toEqual(allLabels);
    expect(activeNavLabel()).toBe(allLabels.find((label) => label.includes("MCP")));
    wrapper.unmount();
  });

  it("shows a no-match hint and keeps the local-session gating ahead of search", async () => {
    installInvoke(null);
    const wrapper = mountSettings(undefined);
    await openDialog(wrapper);

    const localLabels = navLabels();
    expect(localLabels).toHaveLength(11);
    const before = activeNavLabel();

    // 会话级门控先于检索：本地终端下 sudo 分类被过滤 → 搜 "sudo" 无命中。
    typeQuery("sudo");
    await flushPromises();
    expect(navLabels()).toEqual([]);
    expect(document.body.querySelector("[data-test='settings-nav-no-match']")).not.toBeNull();

    // 清空后回到原分类（无命中不改当前分类）。
    document.body.querySelector<HTMLButtonElement>("[data-test='settings-nav-search-clear']")!.click();
    await flushPromises();
    expect(navLabels()).toEqual(localLabels);
    expect(activeNavLabel()).toBe(before);

    // 无关词同样无命中。
    typeQuery("不存在的分类");
    await flushPromises();
    expect(navLabels()).toEqual([]);
    wrapper.unmount();
  });
});
