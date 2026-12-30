// 分屏窗格键盘快捷键：捕获阶段拦截，避免 Alt+数字/方向键被远端 shell 吃掉。
import { onBeforeUnmount, onMounted } from "vue";
import type { UseSplitPanes } from "./useSplitPanes";
import { pickPaneInDirection, type PaneRect } from "../lib/splitExtras";
import { matchSplitShortcut } from "../lib/splitShortcuts";

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.closest(".xterm")) return false;
  return (
    target.tagName === "INPUT" ||
    target.tagName === "TEXTAREA" ||
    target.tagName === "SELECT" ||
    target.isContentEditable
  );
}

function hasBlockingOverlay(target: EventTarget | null): boolean {
  if (target instanceof Element && target.closest('[role="dialog"], [role="alertdialog"]')) return true;
  return Boolean(document.querySelector('[data-slot="dialog-content"], [data-slot="alert-dialog-content"], .split-popover, .split-picker'));
}

function visibleRect(el: Element | null): { left: number; top: number; right: number; bottom: number } | null {
  if (!(el instanceof HTMLElement)) return null;
  const rect = el.getBoundingClientRect();
  if (rect.width <= 1 || rect.height <= 1) return null;
  return { left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom };
}

export function useSplitShortcuts(split: UseSplitPanes): void {
  function onKeydown(event: KeyboardEvent): void {
    if (event.isComposing || !split.splitOpen.value || !split.panes.value.length) return;
    if (isEditableTarget(event.target) || hasBlockingOverlay(event.target)) return;
    const action = matchSplitShortcut(event.key, event, event.code);
    if (!action) return;
    let handled = false;
    if (action.type === "focus-index") {
      if (action.index === 0) {
        split.focusPane(null);
        handled = true;
      } else {
        const pane = split.panes.value[action.index - 1];
        if (pane) {
          split.focusPane(pane.id);
          handled = true;
        }
      }
    } else if (action.type === "focus-direction") {
      const rects: PaneRect[] = [];
      const mainRect = visibleRect(document.querySelector('[data-split-main="true"]'));
      if (mainRect) rects.push({ id: "main", ...mainRect });
      for (const pane of split.panes.value) {
        const rect = visibleRect(document.querySelector(`[data-split-pane-id="${pane.id}"]`));
        if (rect) rects.push({ id: pane.id, ...rect });
      }
      const next = pickPaneInDirection(rects, split.activePaneId.value, action.direction);
      if (next === "main") {
        split.focusPane(null);
        handled = true;
      } else if (next) {
        split.focusPane(next);
        handled = true;
      }
    } else if (action.type === "close-pane") {
      const active = split.activePaneId.value;
      if (active) {
        split.closePane(active);
        handled = true;
      }
    } else if (action.type === "toggle-maximize") {
      const active = split.activePaneId.value;
      if (active) {
        split.toggleMaximizePane(active);
        handled = true;
      }
    }
    if (!handled) {
      // 已识别为分屏快捷键但当前没有可移动/可关闭目标时也吞掉，避免 Alt+方向键/Alt+W 触发宿主返回等默认动作。
      event.preventDefault();
      event.stopPropagation();
      return;
    }
    event.preventDefault();
    event.stopPropagation();
  }

  onMounted(() => window.addEventListener("keydown", onKeydown, true));
  onBeforeUnmount(() => window.removeEventListener("keydown", onKeydown, true));
}