<script setup lang="ts">
/**
 * 分屏布局模板菜单：保存当前窗格排布/连接绑定，用户主动点击才恢复。
 * 不参与 restored 工作台自动重开链路；模板只存连接 id/标题，不存凭据与命令。
 */
import { onBeforeUnmount, onMounted, ref } from "vue";
import { Bookmark, Play, Save, Trash2, X } from "@lucide/vue";
import type { UseSplitPanes } from "../composables/useSplitPanes";
import { confirmDialog } from "../lib/confirmDialog";
import { randomUUID } from "../lib/uuid";
import {
  loadSplitTemplates,
  nextSplitTemplateName,
  persistSplitTemplates,
  removeSplitTemplate,
  upsertSplitTemplate,
  type SplitLayoutTemplate,
} from "../lib/splitExtras";

const props = defineProps<{
  split: UseSplitPanes;
  tileCols: number;
  setTileCols: (cols: number) => void;
  mainConnectionId?: string;
  mainSessionId?: string;
  mainConnected?: boolean;
  t: (key: string, values?: Record<string, string | number>) => string;
  notify: (message: string) => void;
}>();
const emit = defineEmits<{ (event: "applied"): void }>();

const anchor = ref<HTMLElement>();
const open = ref(false);
const name = ref("");
const templates = ref<SplitLayoutTemplate[]>(loadSplitTemplates());
const applyingId = ref("");

function toggle(): void {
  open.value = !open.value;
}

function onDocumentPointerDown(event: PointerEvent): void {
  if (!open.value || applyingId.value) return;
  if (document.querySelector('[data-slot="dialog-content"], [data-slot="alert-dialog-content"]')) return;
  const el = anchor.value;
  if (el && event.target instanceof Node && !el.contains(event.target)) open.value = false;
}

function onDocumentKeydown(event: KeyboardEvent): void {
  if (!open.value || event.key !== "Escape" || event.isComposing || applyingId.value) return;
  if (document.querySelector('[data-slot="dialog-content"], [data-slot="alert-dialog-content"]')) return;
  event.preventDefault();
  event.stopPropagation();
  open.value = false;
}

onMounted(() => {
  document.addEventListener("pointerdown", onDocumentPointerDown, true);
  document.addEventListener("keydown", onDocumentKeydown, true);
});
onBeforeUnmount(() => {
  document.removeEventListener("pointerdown", onDocumentPointerDown, true);
  document.removeEventListener("keydown", onDocumentKeydown, true);
});

function onNameEnter(event: KeyboardEvent): void {
  if (event.isComposing) return;
  event.preventDefault();
  saveCurrent();
}

function saveCurrent(): void {
  if (!props.split.panes.value.length) return;
  const trimmed = name.value.trim();
  const template: SplitLayoutTemplate = {
    id: randomUUID(),
    name: trimmed || nextSplitTemplateName(templates.value, (n) => props.t("splitTemplateDefaultName", { n })),
    tileCols: props.tileCols,
    direction: props.split.splitDirection.value,
    groupColumns: props.split.groupColumns.value,
    panes: props.split.panes.value.map((pane) => ({
      connectionId: pane.connectionId,
      title: pane.title,
      subtitle: pane.subtitle,
    })),
  };
  templates.value = persistSplitTemplates(upsertSplitTemplate(templates.value, template));
  name.value = "";
  props.notify(props.t("splitTemplateSaved"));
}

function remove(id: string): void {
  templates.value = persistSplitTemplates(removeSplitTemplate(templates.value, id));
}

async function apply(template: SplitLayoutTemplate): Promise<void> {
  if (applyingId.value) return;
  applyingId.value = template.id;
  try {
    // 宿主沙箱 iframe 无 allow-modals：window.confirm 恒为 false，必须走应用内确认弹窗。
    if (props.split.panes.value.length && !(await confirmDialog(props.t("splitTemplateReplaceConfirm")))) return;
    props.split.closePicker();
    for (const pane of [...props.split.panes.value]) props.split.closePane(pane.id);
    props.setTileCols(template.tileCols);
    props.split.setDirection(template.direction);
    props.split.setGroupColumns(template.groupColumns);
    const created = props.split.addEmptyPanes(template.panes.length);
    const targets = props.split.panes.value.slice(0, created);
    for (let index = 0; index < targets.length; index += 1) {
      const target = targets[index];
      const saved = template.panes[index];
      if (!saved?.connectionId) continue;
      const reuseMain =
        Boolean(props.mainConnected) &&
        props.mainConnectionId === saved.connectionId &&
        Boolean(props.mainSessionId);
      await props.split.openPaneSession({
        targetPaneId: target.id,
        connectionId: saved.connectionId,
        originSessionId: reuseMain ? props.mainSessionId : undefined,
        title: saved.title,
        subtitle: saved.subtitle,
        reopenBeforeOpen: !reuseMain,
        reopenIfFailed: true,
      });
    }
    open.value = false;
    emit("applied");
  } finally {
    applyingId.value = "";
  }
}
</script>

<template>
  <div ref="anchor" class="split-popover-anchor" :class="{ 'is-open': open }">
    <button
      type="button"
      class="split-footer-button"
      :class="{ 'is-active': open }"
      :title="t('splitTemplateTitle')"
      :aria-label="t('splitTemplateTitle')"
      :aria-expanded="open"
      @click="toggle"
    ><Bookmark /></button>
    <div v-if="open" class="split-popover split-templates-popover" role="dialog" :aria-label="t('splitTemplateTitle')">
      <header class="split-popover-head">
        <strong>{{ t("splitTemplateTitle") }}</strong>
        <button type="button" class="split-popover-close" :title="t('cancel')" :aria-label="t('cancel')" @click="open = false"><X :size="13" /></button>
      </header>
      <div class="split-template-save">
        <input
          v-model="name"
          type="text"
          maxlength="60"
          :placeholder="t('splitTemplateSavePlaceholder')"
          :disabled="!split.panes.value.length"
          @keydown.enter="onNameEnter"
        />
        <button
          type="button"
          class="split-popover-action"
          :disabled="!split.panes.value.length"
          :title="t('splitTemplateSave')"
          @click="saveCurrent"
        ><Save :size="13" aria-hidden="true" /><span>{{ t("splitTemplateSave") }}</span></button>
      </div>
      <div v-if="templates.length" class="split-template-list">
        <div v-for="template in templates" :key="template.id" class="split-template-row">
          <span class="split-template-name" :title="template.name">{{ template.name }}</span>
          <span class="split-template-meta">{{ t("splitTemplatePanes", { count: template.panes.length }) }}</span>
          <button
            type="button"
            class="split-template-icon"
            :disabled="Boolean(applyingId)"
            :title="t('splitTemplateApply')"
            :aria-label="t('splitTemplateApply')"
            @click="apply(template)"
          ><Play :size="13" aria-hidden="true" /></button>
          <button
            type="button"
            class="split-template-icon is-danger"
            :disabled="Boolean(applyingId)"
            :title="t('splitTemplateDelete')"
            :aria-label="t('splitTemplateDelete')"
            @click="remove(template.id)"
          ><Trash2 :size="13" aria-hidden="true" /></button>
        </div>
      </div>
      <p v-else class="split-popover-empty">{{ t("splitTemplateEmpty") }}</p>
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
  width: 264px;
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
.split-template-save { display: flex; gap: 4px; }
.split-template-save input {
  flex: 1;
  min-width: 0;
  height: 24px;
  padding: 0 6px;
  border: 1px solid var(--border);
  border-radius: 4px;
  background: var(--input, transparent);
  color: inherit;
  font-size: 11px;
}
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
.split-popover-action:hover:not(:disabled) { border-color: var(--primary); color: var(--primary); }
.split-popover-action:disabled { opacity: 0.5; cursor: default; }
.split-template-list { display: flex; flex-direction: column; gap: 3px; max-height: 180px; overflow: auto; }
.split-template-row {
  display: flex;
  align-items: center;
  gap: 5px;
  padding: 3px 4px;
  border: 1px solid transparent;
  border-radius: 4px;
}
.split-template-row:hover { background: color-mix(in srgb, var(--foreground) 7%, transparent); }
.split-template-name { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.split-template-meta { color: var(--muted-foreground); font-size: 10px; white-space: nowrap; }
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
.split-template-icon.is-danger:hover { color: var(--destructive); }
.split-popover-empty { margin: 4px 2px; color: var(--muted-foreground); }
</style>