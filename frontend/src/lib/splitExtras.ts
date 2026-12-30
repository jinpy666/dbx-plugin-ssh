// 分屏增强（纯函数 + 持久化）：布局模板、快捷命令变量占位符、方向键焦点导航。
//
// 安全边界：布局模板只在用户主动点击「应用」时恢复连接，绝不参与工作台
// restored 自动重开链路；模板里只存连接 id 与展示名，不存凭据/命令。

import { pluginStore } from "./pluginStore";

export const SPLIT_TEMPLATES_KEY = "ssh-split-layout-templates";
export const SPLIT_TEMPLATES_LIMIT = 20;
const TEMPLATE_NAME_MAX = 60;
const TEMPLATE_PANES_LIMIT = 19;

export interface SplitTemplatePane {
  connectionId: string;
  title: string;
  subtitle: string;
}

export interface SplitLayoutTemplate {
  id: string;
  name: string;
  tileCols: number;
  direction: "column" | "row";
  groupColumns: number;
  panes: SplitTemplatePane[];
}

function cleanString(value: unknown, max = 120): string {
  return typeof value === "string" ? value.trim().slice(0, max) : "";
}

/** 解析持久化模板清单：非法项丢弃、字段截断、id 去重、条数封顶。 */
export function normalizeSplitTemplates(raw: unknown, limit = SPLIT_TEMPLATES_LIMIT): SplitLayoutTemplate[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: SplitLayoutTemplate[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const record = item as Record<string, unknown>;
    const id = cleanString(record.id, 80);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const panesRaw = Array.isArray(record.panes) ? record.panes : [];
    const panes: SplitTemplatePane[] = [];
    for (const pane of panesRaw.slice(0, TEMPLATE_PANES_LIMIT)) {
      if (!pane || typeof pane !== "object" || Array.isArray(pane)) continue;
      const p = pane as Record<string, unknown>;
      const connectionId = cleanString(p.connectionId, 160);
      const title = cleanString(p.title, 120);
      if (!connectionId && !title) continue;
      panes.push({
        connectionId,
        title: title || connectionId,
        subtitle: cleanString(p.subtitle, 200),
      });
    }
    if (!panes.length) continue;
    const tileColsRaw = Number(record.tileCols);
    const tileCols = Number.isFinite(tileColsRaw) ? Math.min(Math.max(Math.round(tileColsRaw), 0), 5) : 0;
    const direction = record.direction === "row" ? "row" : "column";
    const groupRaw = Number(record.groupColumns);
    const groupColumns = Number.isFinite(groupRaw) ? Math.min(Math.max(Math.round(groupRaw), 0), 4) : 0;
    out.push({
      id,
      name: cleanString(record.name, TEMPLATE_NAME_MAX) || id,
      tileCols,
      direction,
      groupColumns,
      panes,
    });
    if (out.length >= limit) break;
  }
  return out;
}

export function loadSplitTemplates(): SplitLayoutTemplate[] {
  try {
    const raw = pluginStore.getItem(SPLIT_TEMPLATES_KEY);
    return normalizeSplitTemplates(raw ? JSON.parse(raw) : null);
  } catch {
    return [];
  }
}

export function persistSplitTemplates(list: readonly SplitLayoutTemplate[]): SplitLayoutTemplate[] {
  const normalized = normalizeSplitTemplates(list);
  try {
    pluginStore.setItem(SPLIT_TEMPLATES_KEY, JSON.stringify(normalized));
  } catch {
    // 存储不可用只失去记忆，不影响当前会话。
  }
  return normalized;
}

/** 当前布局的默认模板名：避开已有名字，防止覆盖同名模板。 */
export function nextSplitTemplateName(
  templates: readonly Pick<SplitLayoutTemplate, "name">[],
  format: (n: number) => string,
): string {
  const used = new Set(templates.map((item) => item.name.trim().toLowerCase()));
  let n = templates.length + 1;
  while (used.has(format(n).trim().toLowerCase())) n += 1;
  return format(n);
}

/** 新增或覆盖同名模板（不区分大小写），超出上限时丢弃最旧记录。 */
export function upsertSplitTemplate(
  list: readonly SplitLayoutTemplate[],
  template: SplitLayoutTemplate,
  limit = SPLIT_TEMPLATES_LIMIT,
): SplitLayoutTemplate[] {
  const name = template.name.trim().slice(0, TEMPLATE_NAME_MAX);
  if (!name || !template.panes.length) return [...list];
  const entry: SplitLayoutTemplate = {
    ...template,
    name,
    panes: template.panes.slice(0, TEMPLATE_PANES_LIMIT),
  };
  const index = list.findIndex(
    (item) => item.id === entry.id || item.name.trim().toLowerCase() === name.toLowerCase(),
  );
  if (index >= 0) {
    const next = [...list];
    next[index] = entry;
    return next;
  }
  return [...list, entry].slice(-limit);
}

export function removeSplitTemplate(list: readonly SplitLayoutTemplate[], id: string): SplitLayoutTemplate[] {
  return list.filter((item) => item.id !== id);
}

/** 提取快捷命令里的 {{变量}} 占位符（保序去重）。 */
export function extractPlaceholders(command: string): string[] {
  const names: string[] = [];
  const seen = new Set<string>();
  const re = /\{\{\s*([^{}]+?)\s*\}\}/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(command))) {
    const key = match[1].trim();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    names.push(key);
  }
  return names;
}

/** 替换已知占位符；未填写的保留原样，方便用户确认后再次编辑。 */
export function applyPlaceholders(command: string, values: Record<string, string>): string {
  return command.replace(/\{\{\s*([^{}]+?)\s*\}\}/g, (whole, rawKey: string) => {
    const key = rawKey.trim();
    const value = values[key];
    return typeof value === "string" && value !== "" ? value : whole;
  });
}

export interface PaneRect {
  id: string;
  left: number;
  top: number;
  right: number;
  bottom: number;
}

export type PaneDirection = "left" | "right" | "up" | "down";

/**
 * 按几何方向选择下一个焦点窗格：主窗格 id 约定为 "main"。
 * 候选必须位于当前窗格该方向的中心点一侧；优先主方向距离小、垂直偏移小者。
 */
export function pickPaneInDirection(
  rects: readonly PaneRect[],
  currentId: string | null,
  direction: PaneDirection,
): string | null {
  const current = rects.find((rect) => rect.id === (currentId ?? "main"));
  if (!current) return null;
  const cx = (current.left + current.right) / 2;
  const cy = (current.top + current.bottom) / 2;
  let best: { id: string; score: number } | null = null;
  for (const rect of rects) {
    if (rect.id === current.id) continue;
    const w = rect.right - rect.left;
    const h = rect.bottom - rect.top;
    if (w <= 1 || h <= 1) continue;
    const rx = (rect.left + rect.right) / 2;
    const ry = (rect.top + rect.bottom) / 2;
    let primary = 0;
    let secondary = 0;
    const tolerance = 2;
    if (direction === "left") {
      // 边缘相邻判定：候选必须整体在当前窗格左侧，侧边并排（如 right-top）不会误判为上/下。
      if (rect.right > current.left + tolerance) continue;
      primary = current.left - rect.right;
      secondary = Math.abs(ry - cy);
    } else if (direction === "right") {
      if (rect.left < current.right - tolerance) continue;
      primary = rect.left - current.right;
      secondary = Math.abs(ry - cy);
    } else if (direction === "up") {
      if (rect.bottom > current.top + tolerance) continue;
      primary = current.top - rect.bottom;
      secondary = Math.abs(rx - cx);
    } else {
      if (rect.top < current.bottom - tolerance) continue;
      primary = rect.top - current.bottom;
      secondary = Math.abs(rx - cx);
    }
    // 垂直偏移惩罚更重：同一行/同列相邻窗格优先于斜对角远处窗格。
    const score = primary + secondary * 2.5;
    if (!best || score < best.score) best = { id: rect.id, score };
  }
  return best?.id ?? null;
}