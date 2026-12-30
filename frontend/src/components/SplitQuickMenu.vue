<script setup lang="ts">
/**
 * 分屏快捷命令菜单：复用全局 quickCommands，支持 {{变量}} 占位符填写；
 * 未开广播时发给当前焦点窗格，广播开启时发给所有未排除的已连接窗格。
 */
import { computed, nextTick, onBeforeUnmount, onMounted, ref } from "vue";
import { ClipboardPaste, Play, X, Zap } from "@lucide/vue";
import type { QuickCommand } from "../lib/quickCommands";
import type { UseSplitPanes } from "../composables/useSplitPanes";
import { applyPlaceholders, extractPlaceholders } from "../lib/splitExtras";

const props = defineProps<{
  commands: readonly QuickCommand[];
  split: UseSplitPanes;
  t: (key: string, values?: Record<string, string | number>) => string;
}>();

const anchor = ref<HTMLElement>();
const open = ref(false);
const query = ref("");
const pending = ref<{
  command: string;
  execute: boolean;
  keys: string[];
  values: Record<string, string>;
} | null>(null);

function close(): void {
  open.value = false;
  pending.value = null;
  query.value = "";
}

function onDocumentPointerDown(event: PointerEvent): void {
  if (!open.value) return;
  const el = anchor.value;
  if (el && event.target instanceof Node && !el.contains(event.target)) close();
}

function onDocumentKeydown(event: KeyboardEvent): void {
  if (!open.value || event.key !== "Escape" || event.isComposing) return;
  if (document.querySelector('[data-slot="dialog-content"], [data-slot="alert-dialog-content"]')) return;
  event.preventDefault();
  event.stopPropagation();
  close();
}

onMounted(() => {
  document.addEventListener("pointerdown", onDocumentPointerDown, true);
  document.addEventListener("keydown", onDocumentKeydown, true);
});
onBeforeUnmount(() => {
  document.removeEventListener("pointerdown", onDocumentPointerDown, true);
  document.removeEventListener("keydown", onDocumentKeydown, true);
});

const visibleCommands = computed(() => {
  const needle = query.value.trim().toLowerCase();
  if (!needle) return props.commands;
  return props.commands.filter(
    (item) =>
      item.name.toLowerCase().includes(needle) ||
      item.command.toLowerCase().includes(needle) ||
      (item.groupName ?? "").toLowerCase().includes(needle),
  );
});

const pendingReady = computed(() => {
  const item = pending.value;
  if (!item) return false;
  return item.keys.every((key) => (item.values[key] ?? "").trim() !== "");
});

function toggle(): void {
  if (open.value) close();
  else open.value = true;
}

function sendResolved(command: string, execute: boolean, values: Record<string, string> = {}): void {
  const resolved = applyPlaceholders(command, values);
  const sent = props.split.sendCommandText(resolved, execute);
  if (sent > 0) {
    const activePaneId = props.split.activePaneId.value;
    close();
    props.split.focusPane(activePaneId);
  }
}

async function choose(command: QuickCommand, execute: boolean): Promise<void> {
  const keys = extractPlaceholders(command.command);
  if (keys.length) {
    const values: Record<string, string> = {};
    for (const key of keys) values[key] = "";
    pending.value = { command: command.command, execute, keys, values };
    await nextTick();
    anchor.value?.querySelector<HTMLInputElement>(".split-quick-field input")?.focus();
    return;
  }
  sendResolved(command.command, execute);
}

function confirmPending(): void {
  const item = pending.value;
  if (!item || !pendingReady.value) return;
  sendResolved(item.command, item.execute, item.values);
}

function onPendingEnter(event: KeyboardEvent): void {
  if (event.isComposing) return;
  event.preventDefault();
  confirmPending();
}
</script>

<template>
  <div ref="anchor" class="split-popover-anchor split-quick-anchor" :class="{ 'is-open': open }">
    <button
      type="button"
      class="split-footer-button"
      :class="{ 'is-active': open }"
      :title="t('splitQuickTitle')"
      :aria-label="t('splitQuickTitle')"
      :aria-expanded="open"
      @click="toggle"
    ><Zap /></button>
    <div v-if="open" class="split-popover split-quick-popover" role="dialog" :aria-label="t('splitQuickTitle')">
      <header class="split-popover-head">
        <strong>{{ t("splitQuickTitle") }}</strong>
        <button type="button" class="split-popover-close" :title="t('cancel')" :aria-label="t('cancel')" @click="toggle"><X :size="13" /></button>
      </header>
      <template v-if="pending">
        <p class="split-quick-pending-name">{{ pending.command }}</p>
        <label v-for="key in pending.keys" :key="key" class="split-quick-field">
          <span class="mono">{{ key }}</span>
          <input
            v-model="pending.values[key]"
            type="text"
            :placeholder="t('splitQuickPlaceholder', { name: key })"
            @keydown.enter="onPendingEnter"
          />
        </label>
        <div class="split-quick-actions">
          <button type="button" class="split-popover-action" @click="pending = null">{{ t("cancel") }}</button>
          <button type="button" class="split-popover-action is-primary" :disabled="!pendingReady" @click="confirmPending">
            {{ t(pending.execute ? "splitQuickSend" : "splitQuickInsert") }}
          </button>
        </div>
      </template>
      <template v-else>
        <input
          v-model="query"
          type="search"
          class="split-quick-search"
          :placeholder="t('quickCommandsSearch')"
        />
        <div v-if="visibleCommands.length" class="split-quick-list">
          <div v-for="item in visibleCommands" :key="item.id" class="split-quick-row" :title="item.command">
            <span class="split-quick-name">{{ item.name }}</span>
            <button
              type="button"
              class="split-template-icon"
              :title="t('quickCommandRun')"
              :aria-label="t('quickCommandRun')"
              @click="choose(item, true)"
            ><Play :size="13" aria-hidden="true" /></button>
            <button
              type="button"
              class="split-template-icon"
              :title="t('quickCommandPaste')"
              :aria-label="t('quickCommandPaste')"
              @click="choose(item, false)"
            ><ClipboardPaste :size="13" aria-hidden="true" /></button>
          </div>
        </div>
        <p v-else class="split-popover-empty">
          {{ commands.length ? t("quickCommandsNoMatch") : t("splitQuickEmpty") }}
        </p>
        <p class="split-quick-hint">{{ t("splitQuickTarget") }}</p>
      </template>
    </div>
  </div>
</template>

<style scoped>
.split-popover-anchor { position: relative; display: flex; }
.split-footer-button.is-active { color: var(--foreground); background: color-mix(in srgb, var(--foreground) 12%, transparent); }
.split-popover {
  position: absolute;
  right: 0;
  bottom: calc(100% + 6px);
  z-index: 12;
  width: 250px;
  padding: 6px;
  display: flex;
  flex-direction: column;
  gap: 5px;
  background: var(--background);
  border: 1px solid var(--border);
  border-radius: var(--radius);
  box-shadow: 0 6px 20px rgb(0 0 0 / 35%);
  font-size: 11px;
  color: var(--foreground);
  pointer-events: auto;
}
.split-popover-head { display: flex; align-items: center; justify-content: space-between; gap: 6px; }
.split-popover-close { border: 0; background: transparent; color: var(--muted-foreground); cursor: pointer; padding: 2px; display: flex; }
.split-popover-close:hover { color: var(--foreground); }
.split-quick-search {
  width: 100%;
  height: 24px;
  padding: 0 6px;
  border: 1px solid var(--border);
  border-radius: 4px;
  background: var(--input, transparent);
  color: inherit;
  font-size: 11px;
}
.split-quick-list { display: flex; flex-direction: column; gap: 2px; max-height: 190px; overflow: auto; }
.split-quick-row {
  display: flex;
  align-items: center;
  gap: 4px;
  padding: 2px 4px;
  border-radius: 4px;
}
.split-quick-row:hover { background: color-mix(in srgb, var(--foreground) 7%, transparent); }
.split-quick-name { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.split-quick-hint { margin: 0; color: var(--muted-foreground); font-size: 10px; line-height: 1.35; }
.split-popover-empty { margin: 4px 2px; color: var(--muted-foreground); }
.split-quick-field { display: flex; flex-direction: column; gap: 2px; color: var(--muted-foreground); }
.split-quick-field input {
  height: 24px;
  padding: 0 6px;
  border: 1px solid var(--border);
  border-radius: 4px;
  background: var(--input, transparent);
  color: var(--foreground);
  font-size: 11px;
}
.split-quick-pending-name { margin: 0; color: var(--muted-foreground); white-space: pre-wrap; word-break: break-all; }
.split-quick-actions { display: flex; justify-content: flex-end; gap: 5px; }
.split-template-icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 20px;
  height: 20px;
  border: 0;
  border-radius: 4px;
  background: transparent;
  color: var(--muted-foreground);
  cursor: pointer;
  padding: 0;
}
.split-template-icon:hover { color: var(--foreground); background: var(--muted); }
.split-popover-action {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  height: 24px;
  padding: 0 7px;
  border: 1px solid var(--border);
  border-radius: 4px;
  background: transparent;
  color: inherit;
  font-size: 11px;
  cursor: pointer;
  white-space: nowrap;
}
.split-popover-action.is-primary { border-color: var(--primary); color: var(--primary); }
.split-popover-action:disabled { opacity: 0.5; cursor: default; }
</style>