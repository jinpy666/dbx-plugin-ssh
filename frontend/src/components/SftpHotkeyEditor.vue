<script setup lang="ts">
// SFTP 面板快捷键编辑器（issue #337）：与终端快捷键编辑器同款交互（点击键位进入
// 录制，下一击成为新绑定；冲突只标注不拦截），区别在于允许 F-键/Delete/Insert 这类
// 裸键、并拒绝标准剪贴板/编辑组合。绑定表权威态在
// useSftpHotkeys 单例（App 面板派发读同一份），改动即时生效并持久化，重开设置弹窗
// 不会出现副本漂移；SettingsDialog 无需 props/emit 穿线。
import { computed, ref, watch } from "vue";
import { X } from "@lucide/vue";
import { useSftpHotkeys } from "../composables/useSftpHotkeys";
import {
  defaultSftpHotkeys,
  formatSftpHotkey,
  recordableSftpCombo,
  SFTP_HOTKEY_ACTIONS,
  type SftpHotkeyActionId,
  type SftpHotkeyBindings,
} from "../lib/sftpHotkeys";

const props = defineProps<{ t: (key: string, values?: Record<string, string | number>) => string }>();

const { sftpHotkeys, applePlatform, update } = useSftpHotkeys();

const MAX_BINDINGS_PER_ACTION = 3;

const recording = ref<{ actionId: SftpHotkeyActionId; index: number | null } | null>(null);
const invalid = ref(false);

function combosOf(actionId: SftpHotkeyActionId): string[] {
  return sftpHotkeys.value[actionId] ?? [];
}

const owners = computed(() => {
  const map = new Map<string, SftpHotkeyActionId[]>();
  for (const action of SFTP_HOTKEY_ACTIONS) {
    for (const combo of combosOf(action.id)) {
      const list = map.get(combo) ?? [];
      list.push(action.id);
      map.set(combo, list);
    }
  }
  return map;
});

function conflictTitle(combo: string, actionId: SftpHotkeyActionId): string {
  const names = (owners.value.get(combo) ?? [])
    .filter((id) => id !== actionId)
    .map((id) => SFTP_HOTKEY_ACTIONS.find((action) => action.id === id))
    .filter((action) => Boolean(action))
    .map((action) => props.t(action!.labelKey));
  return names.length ? props.t("terminalHotkeys.conflict", { name: names.join(", ") }) : "";
}

function isRecording(actionId: SftpHotkeyActionId, index: number | null): boolean {
  const current = recording.value;
  if (!current || current.actionId !== actionId) return false;
  return index == null ? current.index == null : current.index === index;
}

function canAdd(actionId: SftpHotkeyActionId): boolean {
  return combosOf(actionId).length < MAX_BINDINGS_PER_ACTION;
}

function withCombos(actionId: SftpHotkeyActionId, combos: string[]): SftpHotkeyBindings {
  return { ...sftpHotkeys.value, [actionId]: combos };
}

function cancelRecording() {
  recording.value = null;
  invalid.value = false;
}

function startRecording(actionId: SftpHotkeyActionId, index: number | null) {
  invalid.value = false;
  if (isRecording(actionId, index)) {
    cancelRecording();
    return;
  }
  recording.value = { actionId, index };
}

function removeCombo(actionId: SftpHotkeyActionId, combo: string) {
  cancelRecording();
  update(withCombos(actionId, combosOf(actionId).filter((entry) => entry !== combo)));
}

function resetAction(actionId: SftpHotkeyActionId) {
  cancelRecording();
  update(withCombos(actionId, [...defaultSftpHotkeys(applePlatform)[actionId]]));
}

function resetAll() {
  cancelRecording();
  update(defaultSftpHotkeys(applePlatform));
}

/** 录制期挂 window 捕获阶段：设置弹窗是模态的，吞掉事件不影响会话；Esc 取消。 */
function onKeydown(event: KeyboardEvent) {
  const target = recording.value;
  if (!target) return;
  event.preventDefault();
  event.stopPropagation();
  if (event.key === "Escape") {
    cancelRecording();
    return;
  }
  // 仅修饰键：等待主键，保持录制。
  if (["Meta", "Control", "Alt", "Shift"].includes(event.key)) return;
  const canonical = recordableSftpCombo(event);
  if (!canonical) {
    invalid.value = true;
    return;
  }
  invalid.value = false;
  const next = [...combosOf(target.actionId)];
  if (target.index == null) next.push(canonical);
  else next[target.index] = canonical;
  update(withCombos(target.actionId, next.filter((entry, index) => next.indexOf(entry) === index)));
  cancelRecording();
}

watch(recording, (value, _previous, onCleanup) => {
  if (!value) return;
  window.addEventListener("keydown", onKeydown, true);
  onCleanup(() => window.removeEventListener("keydown", onKeydown, true));
});
</script>

<template>
  <div class="sftp-hotkey-editor">
    <div class="sftp-hotkey-toolbar">
      <span class="sftp-hotkey-label">{{ t("sftpHotkeys.sectionTitle") }}</span>
      <button type="button" class="link-button" @click="resetAll">{{ t("terminalHotkeys.resetAll") }}</button>
    </div>
    <p v-if="invalid" class="task-error" role="alert">{{ t("sftpHotkeys.invalidCombo") }}</p>
    <section class="sftp-hotkey-group">
      <div v-for="action in SFTP_HOTKEY_ACTIONS" :key="action.id" class="sftp-hotkey-row" :data-action="action.id">
        <span class="sftp-hotkey-label">{{ t(action.labelKey) }}</span>
        <div class="sftp-hotkey-combos">
          <template v-for="(combo, index) in combosOf(action.id)" :key="`${action.id}-${index}`">
            <button
              type="button"
              class="sftp-hotkey-chip"
              :class="{ recording: isRecording(action.id, index), conflict: conflictTitle(combo, action.id) !== '' }"
              :title="isRecording(action.id, index) ? t('sftpHotkeys.hint') : conflictTitle(combo, action.id)"
              :aria-label="isRecording(action.id, index) ? t('sftpHotkeys.hint') : formatSftpHotkey(combo, applePlatform)"
              @click="startRecording(action.id, index)"
            >
              {{ isRecording(action.id, index) ? t("terminalHotkeys.record") : formatSftpHotkey(combo, applePlatform) }}
            </button>
            <button
              v-if="!isRecording(action.id, index)"
              type="button"
              class="icon-button sftp-hotkey-remove"
              :title="t('terminalHotkeys.unbind')"
              :aria-label="t('terminalHotkeys.unbind')"
              @click="removeCombo(action.id, combo)"
            ><X /></button>
          </template>
          <span v-if="!combosOf(action.id).length && !isRecording(action.id, null)" class="muted sftp-hotkey-unbound">{{ t("terminalHotkeys.unbound") }}</span>
          <button
            v-if="canAdd(action.id) || isRecording(action.id, null)"
            type="button"
            class="link-button sftp-hotkey-add"
            :class="{ recording: isRecording(action.id, null) }"
            @click="startRecording(action.id, null)"
          >{{ isRecording(action.id, null) ? t("terminalHotkeys.record") : t("terminalHotkeys.addBinding") }}</button>
          <button type="button" class="link-button sftp-hotkey-reset" @click="resetAction(action.id)">{{ t("terminalHotkeys.resetOne") }}</button>
        </div>
      </div>
    </section>
    <p class="muted settings-note">{{ t("settingsHotkeys.sftpNote") }}</p>
  </div>
</template>

<style scoped>
.sftp-hotkey-editor { display: flex; flex-direction: column; gap: 10px; }
.sftp-hotkey-toolbar { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
.sftp-hotkey-group { display: flex; flex-direction: column; gap: 6px; }
.sftp-hotkey-row { display: grid; grid-template-columns: minmax(0, 1fr) auto; align-items: center; gap: 8px; border-bottom: 1px solid var(--border); padding-bottom: 6px; }
.sftp-hotkey-group .sftp-hotkey-row:last-child { border-bottom: 0; padding-bottom: 0; }
.sftp-hotkey-label { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 12px; }
.sftp-hotkey-combos { display: flex; flex-wrap: wrap; align-items: center; justify-content: flex-end; gap: 5px; }
.sftp-hotkey-chip { border: 1px solid var(--border); border-radius: 4px; padding: 3px 8px; background: var(--muted); color: var(--foreground); font-family: var(--terminal-font-family); font-size: 11px; cursor: pointer; }
.sftp-hotkey-chip:hover { background: color-mix(in srgb, var(--primary) 12%, var(--muted)); }
.sftp-hotkey-chip.recording { border-color: var(--primary); background: color-mix(in srgb, var(--primary) 18%, transparent); color: var(--primary); }
.sftp-hotkey-chip.conflict { border-color: var(--destructive); color: var(--destructive); }
.sftp-hotkey-unbound { font-size: 11px; }
.sftp-hotkey-remove { width: 20px; height: 20px; }
.sftp-hotkey-add.recording { color: var(--primary); }
</style>
