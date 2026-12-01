// 补全描述翻译覆盖层（issue #263）：FIG 语料描述是英文，这里在渲染前按
// 「命令 → 子命令/选项路径 → 译文」表替换 CompletionItem.description；
// 缺失即回退英文原文，永不丢候选、不改 id/label/edit/排序。
//
// 设计要点
// - 只在主线程做：引擎（含语料）跑在 inline worker 里，译文表不进 worker，
//   也不污染冻结的 FigCompletionSource 接口；以装饰器 withDescriptionOverlay
//   包在 runner 外侧（与 withShellBuiltinsSource 同层）。
// - 译表一命令一文件：./<locale>/<command>.json，经 import.meta.glob 懒加载
//   （单文件构建里 chunk 会被内联，但各表仍是独立模块、首用才求值；社区 PR
//   只需新增/编辑 JSON，无需登记）。键语法见 scripts/fig_i18n/lib.mjs。
// - 同步优先：表已加载或该命令无译表 → resolve 保持同步；仅"首次遇到某个有
//   译表的命令"时返回 Promise（controller 的 thenable 三重 guard 已覆盖）。
// - 仅 zh-CN。zh-TW 无可靠的离线简繁转换，宁可回退英文也不输出错字。

import type { CompletionItem, CompletionResponse } from "../core/types";
import type { FigCompletionSource, FigSourceRequest } from "../fig/source";

export type OverlayLocale = "zh-CN";

/** 界面语言 → 译表语言；无译表的语言返回 null（保持英文）。 */
export function overlayLocaleOf(locale: string | undefined): OverlayLocale | null {
  return locale === "zh-CN" ? "zh-CN" : null;
}

type RawTable = Record<string, string>;
type TableLoader = () => Promise<{ default: RawTable }>;

const loaders: Record<OverlayLocale, Record<string, TableLoader>> = {
  "zh-CN": indexLoaders(
    import.meta.glob<{ default: RawTable }>("./zh-CN/*.json"),
  ),
};

function indexLoaders(glob: Record<string, TableLoader>): Record<string, TableLoader> {
  const out: Record<string, TableLoader> = {};
  for (const [file, load] of Object.entries(glob)) {
    const name = file.replace(/^.*\//, "").replace(/\.json$/, "");
    out[name] = load;
  }
  return out;
}

/**
 * 译表别名：别名命令复用目标命令的译表（与 vendored 语料的 alias 包装模块一一对应，
 * 见 snapshot.json aliasWrappers；descriptionOverlay.spec 校验二者一致）。
 * pip3 上游就是 `{ ...pip, name: "pip3" }`，描述完全相同，不重复维护译表。
 */
export const TABLE_ALIASES: Readonly<Record<string, string>> = { pip3: "pip" };
const tableNameOf = (command: string): string => TABLE_ALIASES[command] ?? command;

/** 键别名展开："-m|--message" → 两条；多段取笛卡尔积（段数/别名数都很小）。 */
export function expandKey(key: string): string[] {
  let acc: string[][] = [[]];
  for (const seg of key.split(" ")) {
    const alts = seg.split("|");
    acc = acc.flatMap((p) => alts.map((a) => [...p, a]));
  }
  return acc.map((p) => p.join(" "));
}

export function compileTable(raw: RawTable): Map<string, string> {
  const map = new Map<string, string>();
  for (const [key, text] of Object.entries(raw)) {
    if (typeof text !== "string" || !text) continue;
    for (const k of expandKey(key)) map.set(k, text);
  }
  return map;
}

const tableCache = new Map<string, Map<string, string> | null>();
const tablePending = new Map<string, Promise<Map<string, string> | null>>();
const cacheKey = (locale: OverlayLocale, command: string) => `${locale}:${tableNameOf(command)}`;

/** 该命令是否有译表（同步，glob 索引）。 */
export function hasTable(locale: OverlayLocale, command: string): boolean {
  return Object.prototype.hasOwnProperty.call(loaders[locale], tableNameOf(command));
}

/** 已加载的译表（未加载返回 undefined；无译表/加载失败返回 null）。 */
export function peekTable(locale: OverlayLocale, command: string): Map<string, string> | null | undefined {
  if (!hasTable(locale, command)) return null;
  return tableCache.get(cacheKey(locale, command));
}

export function loadTable(locale: OverlayLocale, command: string): Promise<Map<string, string> | null> {
  const key = cacheKey(locale, command);
  const hit = tableCache.get(key);
  if (hit !== undefined) return Promise.resolve(hit);
  if (!hasTable(locale, command)) return Promise.resolve(null);
  let pending = tablePending.get(key);
  if (!pending) {
    pending = loaders[locale][tableNameOf(command)]()
      .then((mod) => compileTable(mod.default))
      .catch(() => null) // 译表加载失败 → 回退英文，不影响补全
      .then((table) => {
        tableCache.set(key, table);
        tablePending.delete(key);
        return table;
      });
    tablePending.set(key, pending);
  }
  return pending;
}

/** 测试用：清缓存。 */
export function resetOverlayCacheForTests(): void {
  tableCache.clear();
  tablePending.clear();
}

const PERSISTENT_PREFIX = "[persistent] ";

/**
 * 查一条候选的译文。path 为不含根命令的子命令路径（用户键入形态，含别名）；
 * 选项可能是祖先节点的持久选项，故自深而浅逐级尝试。
 */
export function lookupDescription(
  table: Map<string, string>,
  path: readonly string[],
  kind: CompletionItem["kind"],
  label: string,
): string | undefined {
  if (kind === "subcommand") {
    const hit = table.get([...path, label].join(" "));
    if (hit !== undefined) return hit;
    // 光标所在、尚未键入空格的 token（`git rebase`）已被 parser 标成 Subcommand 并计入
    // path，候选正是它本身：此时 path 末段与 label 相同，应按上一级路径查。
    if (path.length > 0 && path[path.length - 1] === label) {
      return table.get([...path.slice(0, -1), label].join(" "));
    }
    return undefined;
  }
  if (kind === "option") {
    for (let depth = path.length; depth >= 0; depth--) {
      const hit = table.get([...path.slice(0, depth), label].join(" "));
      if (hit !== undefined) return hit;
    }
  }
  return undefined;
}

/** 根命令名：commandPath[0] 为用户键入的 token，可能带路径（/usr/bin/git）。 */
export function rootCommandOf(commandPath: readonly string[]): string | null {
  const first = commandPath[0];
  if (!first) return null;
  const base = first.slice(first.lastIndexOf("/") + 1);
  return base || null;
}

/** 纯函数：把译文套到响应上；无变化时返回原对象（引用稳定）。 */
export function applyOverlay(
  response: CompletionResponse,
  table: Map<string, string>,
): CompletionResponse {
  const path = response.context?.commandPath?.slice(1) ?? [];
  let changed = false;
  const items = response.items.map((item) => {
    if (!item.description || (item.kind !== "subcommand" && item.kind !== "option")) return item;
    const zh = lookupDescription(table, path, item.kind, item.label);
    if (zh === undefined) return item;
    changed = true;
    const prefix = item.description.startsWith(PERSISTENT_PREFIX) ? PERSISTENT_PREFIX : "";
    return { ...item, description: prefix + zh };
  });
  return changed ? { ...response, items } : response;
}

type Resolved = CompletionResponse | null;

/**
 * 装饰器：locale 非 zh-CN / 响应无候选 / 命令无译表 → 原样透传（同步）。
 * 只代理 resolve（冻结接口的全部）；时序形态跟随 inner（同步/thenable）。
 */
export function withDescriptionOverlay(
  inner: FigCompletionSource,
  getLocale: () => string | undefined,
): FigCompletionSource {
  const wrapped = {
    id: inner.id,
    resolve(request: FigSourceRequest): Resolved | Promise<Resolved> {
      const result = inner.resolve(request) as Resolved | Promise<Resolved>;
      let locale: OverlayLocale | null = null;
      try {
        locale = overlayLocaleOf(getLocale());
      } catch {
        locale = null;
      }
      if (!locale) return result;
      const active = locale;
      const translate = (response: Resolved): Resolved | Promise<Resolved> => {
        if (!response || response.state !== "ready" || response.items.length === 0) return response;
        const root = rootCommandOf(response.context?.commandPath ?? []);
        if (!root || !hasTable(active, root)) return response;
        const table = peekTable(active, root);
        if (table !== undefined) return table ? applyOverlay(response, table) : response;
        return loadTable(active, root).then((loaded) => (loaded ? applyOverlay(response, loaded) : response));
      };
      if (result && typeof (result as Promise<Resolved>).then === "function") {
        return (result as Promise<Resolved>).then(translate);
      }
      return translate(result as Resolved);
    },
  };
  // 冻结接口声明为同步签名；thenable 形态与 engineRunner/shellBuiltins 同款桥接。
  return wrapped as unknown as FigCompletionSource;
}
