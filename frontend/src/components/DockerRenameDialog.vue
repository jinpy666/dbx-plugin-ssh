<script setup lang="ts">
// 容器重命名弹窗：只收名称，RPC/刷新/错误态由父层（useDockerContainers）承担。
import { ref, watch } from "vue";
import { Dialog, DialogContent, DialogTitle } from "./ui/dialog";
import { X } from "@lucide/vue";

const props = defineProps<{
  t: (key: string, values?: Record<string, string | number>) => string;
  open: boolean;
  currentName: string;
  busy: boolean;
  error: string;
}>();

const emit = defineEmits<{ close: []; submit: [name: string] }>();

const name = ref("");
const localError = ref("");

watch(
  () => props.open,
  (open) => {
    if (!open) return;
    name.value = props.currentName;
    localError.value = "";
  },
);

function submit(): void {
  const value = name.value.trim();
  if (!value) {
    localError.value = props.t("docker.renameEmpty");
    return;
  }
  localError.value = "";
  emit("submit", value);
}
</script>

<template>
  <Dialog :open="props.open" @update:open="(open: boolean) => { if (!open) emit('close'); }">
    <DialogContent class="docker-dialog docker-rename-dialog" @escape-key-down.prevent>
      <div class="docker-dialog-header">
        <DialogTitle>{{ props.t("docker.renameTitle") }}</DialogTitle>
        <button type="button" class="icon-button" :title="props.t('docker.cancel')" :aria-label="props.t('docker.cancel')" @click="emit('close')">
          <X />
        </button>
      </div>
      <p class="docker-dialog-description">{{ props.t("docker.renameSubtitle") }}</p>
      <label class="docker-field">
        <span>{{ props.t("docker.renameLabel") }}</span>
        <input
          v-model="name"
          class="docker-input mono"
          :placeholder="props.t('docker.renamePlaceholder')"
          :disabled="props.busy"
          data-test="docker-rename-input"
          @keydown.enter.prevent="submit"
        />
      </label>
      <p v-if="localError || props.error" class="docker-error" role="alert">
        {{ localError || props.error }}
      </p>
      <div class="docker-dialog-actions">
        <button type="button" class="docker-secondary-button" :disabled="props.busy" @click="emit('close')">
          {{ props.t("docker.cancel") }}
        </button>
        <button type="button" class="docker-primary-button" :disabled="props.busy" data-test="docker-rename-submit" @click="submit">
          {{ props.busy ? props.t("docker.actionBusy") : props.t("docker.renameSubmit") }}
        </button>
      </div>
    </DialogContent>
  </Dialog>
</template>

<style scoped>
:global(.docker-rename-dialog) {
  max-width: 420px;
}

.docker-dialog-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.docker-dialog-description {
  margin: 6px 0 10px;
  color: var(--muted-foreground);
  font-size: 11px;
  line-height: 1.5;
}

.docker-field {
  display: flex;
  flex-direction: column;
  gap: 3px;
  font-size: 11px;
}

.docker-input {
  border: 1px solid var(--border);
  border-radius: var(--radius-control);
  background: transparent;
  padding: 5px 8px;
  color: inherit;
  font: inherit;
}

.docker-error {
  margin: 8px 0 0;
  color: var(--danger, #d64545);
  font-size: 11px;
  white-space: pre-line;
}

.docker-dialog-actions {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
  margin-top: 12px;
}

.docker-secondary-button,
.docker-primary-button {
  border: 1px solid var(--border, rgba(128, 128, 128, 0.35));
  border-radius: var(--radius);
  background: transparent;
  padding: 4px 12px;
  color: inherit;
  font-size: 12px;
  cursor: pointer;
}

.docker-primary-button {
  border-color: #2496ed;
  background: #2496ed;
  color: #fff;
}

.docker-secondary-button:disabled,
.docker-primary-button:disabled {
  opacity: 0.5;
  cursor: default;
}
</style>
