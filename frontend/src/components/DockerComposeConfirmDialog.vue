<script setup lang="ts">
// Compose 动作确认弹窗：只呈现项目名、动作与影响面，执行/刷新在父层。
import { computed, ref, watch } from "vue";
import { Dialog, DialogContent, DialogTitle } from "./ui/dialog";
import { Loader2, X } from "@lucide/vue";

const props = defineProps<{
  t: (key: string, values?: Record<string, string | number>) => string;
  open: boolean;
  project: string;
  action: string;
  busy: boolean;
  error: string;
  /** `up` 的默认 compose 文件（来自列表行的 ConfigFiles）。 */
  configFile?: string;
}>();

const emit = defineEmits<{ close: []; confirm: [configFile: string] }>();

const configFile = ref("");
const localError = ref("");

watch(
  () => [props.open, props.action, props.configFile] as const,
  ([open]) => {
    if (!open) return;
    configFile.value = props.configFile || "";
    localError.value = "";
  },
  { immediate: true },
);

function submit(): void {
  if (props.action === "up") {
    const value = configFile.value.trim();
    const lower = value.toLowerCase();
    if (!value.startsWith("/") || (!lower.endsWith(".yml") && !lower.endsWith(".yaml"))) {
      localError.value = props.t("docker.composeActionUpRequired");
      return;
    }
    emit("confirm", value);
    return;
  }
  emit("confirm", "");
}

const actionLabel = computed(() => {
  const suffix = props.action ? props.action[0].toUpperCase() + props.action.slice(1) : "";
  return props.t(`docker.composeAction${suffix}`);
});
</script>

<template>
  <Dialog :open="props.open" @update:open="(open: boolean) => { if (!open) emit('close'); }">
    <DialogContent class="docker-dialog docker-compose-confirm" @escape-key-down.prevent>
      <div class="docker-dialog-header">
        <div>
          <DialogTitle>
            {{ props.t("docker.composeActionTitle", { action: actionLabel, project: props.project }) }}
          </DialogTitle>
          <p class="docker-dialog-description">{{ props.t("docker.composeActionWarning") }}</p>
        </div>
        <button type="button" class="icon-button" :title="props.t('docker.cancel')" :aria-label="props.t('docker.cancel')" @click="emit('close')"><X /></button>
      </div>
      <p class="docker-compose-confirm-project mono" data-test="docker-compose-confirm-project">{{ props.project }}</p>
      <label v-if="props.action === 'up'" class="docker-compose-confirm-field">
        <span>{{ props.t("docker.composeActionUpPath") }}</span>
        <input
          v-model="configFile"
          class="docker-compose-confirm-input mono"
          :placeholder="props.t('docker.composeActionUpPathPlaceholder')"
          :disabled="props.busy"
          data-test="docker-compose-up-config"
          @keydown.enter.prevent="submit"
        />
      </label>
      <p v-if="localError" class="docker-error" role="alert">{{ localError }}</p>
      <p v-if="props.error" class="docker-error" role="alert">{{ props.error }}</p>
      <div class="docker-dialog-actions">
        <button type="button" class="docker-secondary-button" :disabled="props.busy" @click="emit('close')">{{ props.t("docker.cancel") }}</button>
        <button type="button" class="docker-primary-button" :disabled="props.busy" data-test="docker-compose-confirm" @click="submit">
          <Loader2 v-if="props.busy" class="spinning" />
          {{ props.t("docker.composeActionSubmit") }}
        </button>
      </div>
    </DialogContent>
  </Dialog>
</template>

<style scoped>
:global(.docker-compose-confirm) {
  max-width: 460px;
}

.docker-dialog-header {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 8px;
}

.docker-dialog-description {
  margin: 4px 0 10px;
  color: var(--muted-foreground);
  font-size: 11px;
  line-height: 1.5;
}

.docker-compose-confirm-project {
  margin: 0 0 8px;
  font-size: 11px;
  opacity: 0.8;
}

.docker-compose-confirm-field {
  display: flex;
  flex-direction: column;
  gap: 3px;
  margin-bottom: 8px;
  font-size: 11px;
}

.docker-compose-confirm-input {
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
  line-height: 1.45;
  white-space: pre-line;
}

.spinning {
  animation: docker-compose-confirm-spin 1s linear infinite;
}

@keyframes docker-compose-confirm-spin {
  to {
    transform: rotate(360deg);
  }
}
</style>
