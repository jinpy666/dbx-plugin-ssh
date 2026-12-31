// 结构守卫：文件体积预算 + 层方向。
//
// 为什么需要：前端已经出现 App.vue 1.2 万行、lib/i18n.ts 1 万行这类单体。
// 单文件继续膨胀会让 review、并行修改与测试定位都失控，而且这类退化在 PR 里
// 只能靠肉眼拦。本 spec 扫描真实源码，把「生产源码 ≤ 600 行、spec/测试 ≤ 1200
// 行」和「lib/ 不得反向依赖 components/ 或 App.vue」变成可执行的检查。
//
// 存量债务用冻结白名单过渡：条目值 = 当前行数，只允许收缩——文件缩到预算内
// 或被删除后，条目必须删除，否则测试失败。
//
// 白名单从真实文件树生成（失败信息里给出 `路径: 行数`），不要手写行数。
import { describe, expect, it } from "vitest";

// Vite 的 `?raw` 把源码内联进测试模块，无需 fs；键相对本 spec 所在目录
// （src/），如 "./App.vue"、"./lib/i18n.ts"。
const SOURCES = import.meta.glob("./**/*.{ts,vue}", {
  query: "?raw",
  eager: true,
  import: "default",
}) as Record<string, string>;

const MAX_SOURCE_LINES = 600;
const MAX_SPEC_LINES = 1_200;

/** 迁移期白名单：路径 → 当前允许的行数。 */
const LINE_ALLOWLIST: Record<string, number> = {
  // +28：只读连接 Quick Sudo 审批回调（确认弹窗 + 决策 RPC）。
  // +53：issue #360 SFTP 框选接线 + Ctrl/Cmd+A 全选 + 空白右键多选入口
  //      + 紧凑行高开关（模板 + 脚本，含批量栏拖动中隐藏与幻影高亮清理）。
  // +35：issue #360 续作 SFTP 复选框多选（表头三态 + 行级 toggle 接线）。
  // +6：issue #363 串口自定义波特率与 connection/protocol 串口配置透传接线。
  // +17：W03 批删单 RPC 本地对账——reconcile 纯函数 import + useSftpDelete
  //      onDeleted 接线 + reconcileSftpDeletion（列表/选中/侧栏树三处摘除）。
  // +58：W09 命令历史四项加固接线（resolveEnterCommand/lineReplaced 接线、远端
  //      历史导入合并与时间戳、times/meta 容量跟环上限、面板开启期间就地刷新）。
  // +20：issue #371 快速命令导出接线（serializeQuickCommandExport +
  //      exportSanitizedJson 落盘 handler）+ issue #370 上传任务卡落点路径行。
  // +154：#372 跨会话分屏接线（工具条一级分屏菜单、空窗格创建与定向选择、
  //      右键定向分屏、窗格替换选择器入口）+ 布局图格菜单；
  //      -25：#369 review 移除保存连接直拨（选择器只列存活会话）。
  // +4：分屏「复制当前会话」入口接线（分屏菜单 / 选择器 / 空窗格 @clone + canCloneSession 解包）。
  // +28：分屏选择器「已保存的连接」分节接线（listHostConnections 依赖、pickSaved 解包、
  //      展示名/悬停提示助手、保存连接 v-for 与空态合并判断）。
  // +62：分屏深度审查修复接线（主会话重命名 Esc、分屏外观/字体同步、滚轮缩放、中键粘贴、田字栏位）。
  // +2：分屏二轮审查（布局选择器补齐差额格、窗格数变化同步 scrollback、Esc 关闭会话选择器）。
  // +11：分屏三轮审查（右键分屏方向退出田字、广播粘贴逐端括号粘贴、最大化焦点还原/选择器可见）。
  // +41：分屏五轮审查（窗格输入编码接线、文件拖放拦截与提示接线）。
  // +187：分屏窗格命令建议/补全接线（活动窗格行缓冲、浮层 slot 与动态目标切换）。
  // +77：custom 的监控内存卡、外部编辑器双击与冲突确认、侧键/滚动记忆等接线净增。
  // +2：冲突确认弹窗补入 modalOpenStates 焦点表（两行：状态项 + 注释）。
  // +27：SFTP 列拖拽排序（列顺序状态/恢复/持久化、表头与行模板按序渲染、拖拽样式）。
  // -2：列拖拽改为 pointer 事件（去掉 draggable/drag 事件绑定，避免触发上传）。
  // +28：列拖拽视觉反馈（源列高亮、插入指示线、全局 grabbing 光标；不用浮签）。
  // +14：鼠标侧键后退/前进改为面板 capture 拦截（pointerdown/mousedown/mouseup/auxclick）。
  // +5：普通按键按下清理侧键残留态（避免面板外松开后下一次左键误触发）。
  // +8：列间分隔线 CSS（表头/行右缘细线）。
  "./App.vue": 13885,
  // 4960 基线 + 28 行：Docker sudo 模式七语文案（每语 4 个 key）
  // +21：只读连接 sudo 逐条确认弹窗七语文案。
  // +14：issue #360 sftpBatch.selectAll/invert 七语（每语 2 个 key）。
  // +14：sz/ZMODEM 零保存提示与保存超时兜底文案（每语 2 个 key，issue #361）。
  // +7：issue #360 续作 sftpBatch.selectEntry 七语（每语 1 个 key）。
  // +9：W03 sftpBatch.deleteFailed 七语（每语 1 个 key + 2 条注释）。
  // +118：#372 分屏菜单 / 空窗格 / 定向选择 / 布局图格 / 保存连接七语；
  //       -21：#369 review 移除保存连接三键 ×7 语。
  // +7：分屏选择器「已保存的连接」七语新 key splitPaneSavedLabel（并改写提示文案）。
  "./lib/i18n.ts": 5166,
  // +4：issue #361 分块本机落盘 local/save/{start,chunk,finish,cancel} mock 分支。
  // +31：W03 批量删除单 RPC mock（sftp/deleteMany / sudo/removeMany 逐路径
  //      摘除 + {deleted, failed} 契约 + 段边界助手 isMockPathAtOrUnder）。
  "./mockDbxHost.ts": 2455,
  // +3：issue #371 export-quick-commands 事件透传（emit 类型 + 转发）。
  "./components/SettingsDialog.vue": 1883,
  // +49：分屏 IME fallback 生命周期两用例 + fakeTerminal 工厂。
  "./composables/useSplitPanes.spec.ts": 1249,
  "./composables/useCommandSuggestions.ts": 659,
  // +15：分屏 macOS WebKit IME fallback 装配/释放（attachPaneInputFallback 可选
  //      依赖 + runtime.disposeInputFallback 生命周期，吸收 dbx-plugin-remotex 0.1.9）。
  "./composables/useSplitPanes.ts": 615,
  "./composables/useTransferQueue.ts": 611,
};

/**
 * 方向白名单：lib/ 里今天仍引用 components/ 的文件。
 * 只允许收缩：条目必须仍然违规，否则失败。
 */
const DIRECTION_ALLOWLIST: string[] = ["./lib/fileIcons.ts"];

function countLines(text: string): number {
  return text.replace(/\n$/, "").split("\n").length;
}

function isSpec(key: string): boolean {
  return (
    key.endsWith(".spec.ts") ||
    key.endsWith(".test.ts") ||
    key.includes("/testing/")
  );
}

function budgetFor(key: string): number {
  return isSpec(key) ? MAX_SPEC_LINES : MAX_SOURCE_LINES;
}

/** 超预算文件 + 陈旧白名单条目。空输入必须返回空结果。 */
function lineViolations(
  sources: Record<string, string>,
  allow: Record<string, number>,
): string[] {
  const out: string[] = [];
  for (const [key, text] of Object.entries(sources)) {
    const lines = countLines(text);
    const limit = allow[key] ?? budgetFor(key);
    if (lines > limit) out.push(`${key}: ${lines} > ${limit}`);
  }
  for (const [key, allowed] of Object.entries(allow)) {
    const budget = budgetFor(key);
    if (allowed <= budget) {
      out.push(`${key}: 白名单值 ${allowed} 必须大于预算 ${budget}（冻结的是超标行数）`);
      continue;
    }
    const text = sources[key];
    if (text === undefined) continue; // 失效条目由 deadLineEntries 负责
    const lines = countLines(text);
    if (lines <= budget) {
      out.push(`${key}: 白名单条目已陈旧（${lines} <= 预算 ${budget}，允许 ${allowed}）`);
    }
  }
  return out;
}

/** 白名单条目对应的文件已被移动/删除。 */
function deadLineEntries(
  sources: Record<string, string>,
  allow: Record<string, number>,
): string[] {
  return Object.keys(allow).filter((key) => sources[key] === undefined);
}

const IMPORT_SPECIFIER =
  /(?:\bfrom\s*|\bimport\s*\(\s*|^import\s+)["'`]([^"'`]+)["'`]/gm;

/** 把 import 说明符解析成本 spec 视角的键（"./lib/x"）；裸模块返回 null。 */
function resolveKey(from: string, spec: string): string | null {
  const clean = spec.split("?")[0].split("#")[0];
  const aliased = clean.startsWith("@/");
  if (!aliased && !clean.startsWith(".")) return null;
  const parts = aliased ? [] : from.split("/").slice(0, -1).filter((p) => p !== "" && p !== ".");
  const segments = aliased ? clean.slice(2).split("/") : clean.split("/");
  for (const segment of segments) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") parts.pop();
    else parts.push(segment);
  }
  return "./" + parts.join("/");
}

/** `lib/` 是被单测直接覆盖的纯逻辑层；spec 文件可在测试里挂组件，不受此限。 */
function upwardImports(key: string, text: string): string[] {
  if (!key.startsWith("./lib/") || isSpec(key)) return [];
  const out: string[] = [];
  for (const match of text.matchAll(IMPORT_SPECIFIER)) {
    const target = resolveKey(key, match[1]);
    if (target === "./App.vue" || target?.startsWith("./components/")) {
      out.push(`${key} -> ${match[1]}`);
    }
  }
  return out;
}

function directionViolations(
  sources: Record<string, string>,
  allow: string[],
): string[] {
  const out: string[] = [];
  for (const [key, text] of Object.entries(sources)) {
    if (allow.includes(key)) continue;
    out.push(...upwardImports(key, text));
  }
  return out;
}

/** 方向白名单里已经不再违规（或文件已删）的条目。 */
function deadDirectionEntries(
  sources: Record<string, string>,
  allow: string[],
): string[] {
  return allow.filter((key) => {
    const text = sources[key];
    return text === undefined || upwardImports(key, text).length === 0;
  });
}

describe("structure guards", () => {
  describe("file budgets", () => {
    it("accepts empty input", () => {
      expect(lineViolations({}, {})).toEqual([]);
      expect(deadLineEntries({}, {})).toEqual([]);
    });

    it("detects an over-budget source file", () => {
      expect(lineViolations({ "./big.ts": "x\n".repeat(601) }, {})).toEqual([
        "./big.ts: 601 > 600",
      ]);
      expect(lineViolations({ "./ok.ts": "x\n".repeat(600) }, {})).toEqual([]);
    });

    it("applies the larger spec budget to spec and testing files", () => {
      expect(lineViolations({ "./a.spec.ts": "x\n".repeat(1200) }, {})).toEqual([]);
      expect(lineViolations({ "./a.spec.ts": "x\n".repeat(1201) }, {})).toEqual([
        "./a.spec.ts: 1201 > 1200",
      ]);
      expect(lineViolations({ "./a.test.ts": "x\n".repeat(1200) }, {})).toEqual([]);
      expect(
        lineViolations({ "./lib/testing/helper.ts": "x\n".repeat(1200) }, {}),
      ).toEqual([]);
    });

    it("keeps an allowlist entry that still covers the file quiet", () => {
      expect(lineViolations({ "./big.ts": "x\n".repeat(700) }, { "./big.ts": 700 })).toEqual([]);
    });

    it("detects a stale allowlist entry (file shrank into budget)", () => {
      const out = lineViolations(
        { "./was-big.ts": "x\n".repeat(600) },
        { "./was-big.ts": 800 },
      );
      expect(out).toHaveLength(1);
      expect(out[0]).toContain("陈旧");
    });

    it("detects a dead allowlist entry (file deleted)", () => {
      expect(deadLineEntries({ "./other.ts": "x\n" }, { "./gone.ts": 900 })).toEqual([
        "./gone.ts",
      ]);
    });
  });

  describe("layer direction", () => {
    it("accepts empty input", () => {
      expect(directionViolations({}, [])).toEqual([]);
      expect(deadDirectionEntries({}, [])).toEqual([]);
    });

    it("detects lib importing components", () => {
      const sources = { "./lib/a.ts": 'import X from "../components/X.vue";\n' };
      expect(directionViolations(sources, [])).toEqual([
        "./lib/a.ts -> ../components/X.vue",
      ]);
      expect(directionViolations(sources, ["./lib/a.ts"])).toEqual([]);
    });

    it("resolves the @/ alias too", () => {
      const sources = { "./lib/a.ts": 'import X from "@/components/X.vue";\n' };
      expect(directionViolations(sources, [])).toEqual([
        "./lib/a.ts -> @/components/X.vue",
      ]);
    });

    it("ignores non-lib layers and specs", () => {
      const text = 'import X from "../components/X.vue";\n';
      const sources = { "./composables/a.ts": text, "./lib/a.spec.ts": text };
      expect(directionViolations(sources, [])).toEqual([]);
    });

    it("detects a dead direction entry", () => {
      const sources = { "./lib/a.ts": 'import { x } from "./x";\n' };
      expect(deadDirectionEntries(sources, ["./lib/a.ts"])).toEqual(["./lib/a.ts"]);
    });
  });

  describe("real tree", () => {
    it("scans the whole tree (guard is not vacuous)", () => {
      expect(Object.keys(SOURCES).length).toBeGreaterThan(500);
      expect(SOURCES["./App.vue"]).toBeTypeOf("string");
      expect(SOURCES["./lib/i18n.ts"]).toBeTypeOf("string");
    });

    it("keeps every file within budget", () => {
      expect(lineViolations(SOURCES, LINE_ALLOWLIST)).toEqual([]);
    });

    it("keeps the allowlist alive (only allowed to shrink)", () => {
      expect(deadLineEntries(SOURCES, LINE_ALLOWLIST)).toEqual([]);
    });

    it("keeps lib free of component imports", () => {
      expect(directionViolations(SOURCES, DIRECTION_ALLOWLIST)).toEqual([]);
      expect(deadDirectionEntries(SOURCES, DIRECTION_ALLOWLIST)).toEqual([]);
    });
  });
});
