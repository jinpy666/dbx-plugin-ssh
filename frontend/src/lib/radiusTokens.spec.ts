// W08 契约：插件圆角跟随宿主设计令牌。shared/frontend/themeSync.ts 已把
// --radius 绑定到宿主 --radius-md（缺失回退 6px），style.css 只需从 --radius
// 派生子令牌供标签页 / 批量发送条 / 弹层 / 侧栏面板引用，禁止自定义属性环。
// @ts-expect-error — Node built-in types are not included in the frontend tsconfig.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { themeBridgeCss } from "../../../shared/frontend/themeSync";

const styleCss = readFileSync(new URL("../style.css", import.meta.url), "utf8");
const monitorCss = readFileSync(new URL("../monitorPanel.css", import.meta.url), "utf8");
const dockerTabsVue = readFileSync(new URL("../components/DockerViewTabs.vue", import.meta.url), "utf8");
const metricsVue = readFileSync(new URL("../components/MetricsPanel.vue", import.meta.url), "utf8");
const monitorPanelVue = readFileSync(new URL("../components/MonitorPanel.vue", import.meta.url), "utf8");
const component = (name: string): string => {
  const vue = readFileSync(new URL(`../components/${name}`, import.meta.url), "utf8");
  const styles = [...vue.matchAll(/<style[^>]*>([\s\S]*?)<\/style>/g)].map((m) => m[1]);
  return styles.length ? styles.join("\n") : vue;
};

function stripComments(css: string): string {
  return css.replace(/\/\*[\s\S]*?\*\//g, "").replace(/<style[^>]*>|<\/style>/g, "");
}

function declarationsFor(css: string, selector: string): Record<string, string> {
  const body = stripComments(css);
  const result: Record<string, string> = {};
  for (const match of body.matchAll(/([^{}]+)\{([^}]*)\}/g)) {
    const selectors = match[1].split(",").map((s) => s.trim());
    if (!selectors.includes(selector)) continue;
    for (const raw of match[2].split(";")) {
      const decl = raw.trim();
      const colon = decl.indexOf(":");
      if (colon <= 0) continue;
      result[decl.slice(0, colon).trim()] = decl.slice(colon + 1).trim();
    }
  }
  return result;
}

describe("style.css 圆角令牌派生（W08）", () => {
  const root = declarationsFor(styleCss, ":root");

  it("保留 --radius 6px 静态回退，并派生 RX 档位", () => {
    expect(root["--radius"]).toBe("6px");
    expect(root["--radius-xs"]).toBe("max(2px, calc(var(--radius) - 3px))");
    expect(root["--radius-sm"]).toBe("calc(var(--radius) - 2px)");
    expect(root["--radius-control"]).toBe("calc(var(--radius) + 1px)");
    expect(root["--radius-md"]).toBe("6px");
    expect(root["--radius-lg"]).toBe("calc(var(--radius) + 2px)");
    expect(root["--radius-panel"]).toBe("calc(var(--radius) + 4px)");
    expect(root["--radius-pill"]).toBe("999px");
  });

  it("--radius 与 --radius-md 不得自引用，避免与主题桥形成自定义属性环", () => {
    expect(root["--radius"]).not.toMatch(/var\(/);
    expect(root["--radius-md"]).not.toMatch(/var\(/);
    expect(stripComments(styleCss)).not.toMatch(/--radius\s*:\s*var\(--radius/);
    expect(stripComments(styleCss)).not.toMatch(/--radius-md\s*:\s*var\(--radius/);
  });

  it("主题桥只把 --radius 绑到 --radius-md（缺失回退 6px），不重定义 --radius-md", () => {
    const bridge = themeBridgeCss();
    expect(bridge).toContain("--radius:var(--radius-md,6px)");
    expect(bridge).not.toMatch(/--radius-md\s*:/);
  });

  const selectors: Record<string, string> = {
    // 标签页
    ".sftp-side-tabs button": "var(--radius-sm)",
    ".panel-palette-row": "var(--radius-sm)",
    ".panel-toolbar-reveal": "var(--radius)",
    // 批量发送条
    ".batch-bar-targets": "var(--radius-sm)",
    ".batch-bar-input": "var(--radius-sm)",
    ".batch-mode-switch": "var(--radius)",
    ".batch-upload-file-row": "var(--radius)",
    ".batch-target-row": "var(--radius)",
    // 弹层
    ".connect-card": "var(--radius-panel)",
    ".metrics-workbench-float": "var(--radius-panel)",
    ".ssh-open-with-menu": "var(--radius-lg)",
    ".app-tooltip": "var(--radius)",
    ".vnc-scale-switch": "var(--radius-lg)",
    // 侧栏面板
    ".sftp-side-rail button": "var(--radius-sm)",
  };

  for (const [selector, expected] of Object.entries(selectors)) {
    it(`${selector} 使用 ${expected}`, () => {
      expect(declarationsFor(styleCss, selector)["border-radius"]).toBe(expected);
    });
  }

  it("不再保留 12px / 14px 等明显偏大的固定圆角", () => {
    const body = stripComments(styleCss);
    expect(body).not.toMatch(/border-radius:\s*(12|14)px/);
  });
});

describe("组件与监控面的圆角跟随", () => {
  it("容器视图标签页与监控过滤条使用派生令牌", () => {
    expect(dockerTabsVue).toMatch(/\.docker-view-tab\s*\{[^}]*border-radius:\s*var\(--radius-control\)/);
    expect(monitorPanelVue).toMatch(/\.monitor-filter\s*\{[^}]*border-radius:\s*var\(--radius-lg\)/);
    expect(declarationsFor(component("DockerDetailPane.vue"), ".docker-detail-tab")["border-radius"]).toBe("var(--radius-control)");
  });

  it("监控面板弹层与批量命令条使用派生令牌", () => {
    expect(declarationsFor(monitorCss, ".monitor-dialog")["border-radius"]).toBe("var(--radius-panel)");
    expect(declarationsFor(monitorCss, ".monitor-confirm")["border-radius"]).toBe("var(--radius-lg)");
    expect(declarationsFor(monitorCss, ".monitor-transfer-list")["border-radius"]).toBe("var(--radius-lg)");
    expect(declarationsFor(monitorCss, ".monitor-bulk-command textarea")["border-radius"]).toBe("var(--radius-lg)");
    expect(declarationsFor(monitorCss, ".monitor-bulk-run")["border-radius"]).toBe("var(--radius-lg)");
    expect(stripComments(monitorCss)).not.toMatch(/border-radius:\s*12px/);
  });

  it("指标面板卡片半径令牌派生自 --radius，10px 控件档跟随", () => {
    expect(metricsVue).toMatch(/--metrics-card-radius:\s*var\(--radius-panel\)/);
    expect(metricsVue).not.toContain("border-radius: 10px");
  });
});

describe("Docker 与监控弹层/面板的剩余固定圆角（r1）", () => {
  it("Docker 浮窗与监控卡片跟随 --radius-panel", () => {
    expect(declarationsFor(component("DockerWindow.vue"), ".docker-float")["border-radius"]).toBe("var(--radius-panel)");
    expect(declarationsFor(component("DockerMonitorPane.vue"), ".docker-metric-card")["border-radius"]).toBe("var(--radius-panel)");
  });

  it("监控阈值弹层 / 分组管理 / 对比抽屉使用派生令牌", () => {
    const threshold = component("MonitorThresholdMenu.vue");
    expect(declarationsFor(threshold, ".monitor-threshold-popover")["border-radius"]).toBe("var(--radius-panel)");
    expect(declarationsFor(threshold, ".monitor-threshold-row input")["border-radius"]).toBe("var(--radius)");
    expect(declarationsFor(threshold, ".monitor-threshold-actions button")["border-radius"]).toBe("var(--radius)");

    const manager = component("MonitorGroupManager.vue");
    expect((stripComments(manager).match(/border-radius:\s*var\(--radius-panel\)/g) ?? []).length).toBe(2);
    expect(stripComments(manager)).not.toMatch(/border-radius:\s*(0\.625rem|0\.5rem|0\.375rem)/);
    expect(declarationsFor(manager, ".monitor-group-input")["border-radius"]).toBe("var(--radius)");
    expect(declarationsFor(manager, ".monitor-group-delete")["border-radius"]).toBe("var(--radius)");

    const drawer = component("MonitorCompareDrawer.vue");
    expect(declarationsFor(drawer, ".monitor-compare-metrics")["border-radius"]).toBe("var(--radius-panel)");
    expect(declarationsFor(drawer, ".monitor-compare-chart")["border-radius"]).toBe("var(--radius-panel)");
  });

  it("Docker 弹窗输入控件统一 --radius-control、按钮统一 --radius", () => {
    const inputDialogs: Array<[string, string]> = [
      ["DockerCloneDialog.vue", ".docker-input"],
      ["DockerComposeConfirmDialog.vue", ".docker-compose-confirm-input"],
      ["DockerCommitDialog.vue", ".docker-input"],
      ["DockerCreateContainerDialog.vue", ".docker-input"],
      ["DockerImageDialogs.vue", ".docker-input"],
      ["DockerRenameDialog.vue", ".docker-input"],
      ["DockerResourceCreateDialog.vue", ".docker-input"],
    ];
    for (const [file, selector] of inputDialogs) {
      expect(declarationsFor(component(file), selector)["border-radius"], file).toBe("var(--radius-control)");
    }
    const createCss = component("DockerCreateContainerDialog.vue");
    expect(declarationsFor(createCss, ".docker-textarea")["border-radius"]).toBe("var(--radius-control)");
    expect(declarationsFor(createCss, ".docker-select")["border-radius"]).toBe("var(--radius-control)");

    const buttonDialogs = [
      "DockerActionConfirmDialog.vue",
      "DockerCloneDialog.vue",
      "DockerCreateContainerDialog.vue",
      "DockerImageDialogs.vue",
      "DockerRenameDialog.vue",
      "DockerResourceConfirmDialog.vue",
    ];
    for (const file of buttonDialogs) {
      expect(declarationsFor(component(file), ".docker-secondary-button")["border-radius"], file).toBe("var(--radius)");
    }

    expect(declarationsFor(component("DockerEnginePane.vue"), ".docker-prune-target")["border-radius"]).toBe("var(--radius-control)");
    expect(declarationsFor(component("DockerEnginePane.vue"), ".docker-engine-card")["border-radius"]).toBe("var(--radius-lg)");
    expect(declarationsFor(component("DockerEngineSettings.vue"), ".docker-engine-field input")["border-radius"]).toBe("var(--radius)");
  });

  it("命令补全 / 标签菜单弹层用 --radius-lg，Docker 列表搜索与行统一令牌", () => {
    expect(declarationsFor(component("CommandSuggestions.vue"), ".command-suggestions")["border-radius"]).toBe("var(--radius-lg)");
    expect(declarationsFor(component("CompletionMenu.vue"), ".completion-menu")["border-radius"]).toBe("var(--radius-lg)");
    expect(declarationsFor(component("DockerResourceList.vue"), ".docker-tag-menu")["border-radius"]).toBe("var(--radius-lg)");
    for (const file of ["DockerResourceList.vue", "DockerContainerList.vue"]) {
      expect(declarationsFor(component(file), ".docker-search")["border-radius"], file).toBe("var(--radius-control)");
    }
    expect(declarationsFor(component("DockerContainerList.vue"), ".docker-row")["border-radius"]).toBe("var(--radius-lg)");
  });
});
