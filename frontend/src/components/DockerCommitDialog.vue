<script setup lang="ts">
// 容器提交为镜像：仓库名 / 标签 / 备注 / 是否暂停容器。执行与刷新在父层
// （useDockerContainers），本组件只收输入并做同规则的即时校验。
import { ref, watch } from "vue";
import { Dialog, DialogContent, DialogTitle } from "./ui/dialog";
import { Loader2, X } from "@lucide/vue";
import type { DockerCommitRequest } from "../composables/useDockerContainers";

const props = defineProps<{
  t: (key: string, values?: Record<string, string | number>) => string;
  open: boolean;
  containerName: string;
  busy: boolean;
  error: string;
}>();

const emit = defineEmits<{ close: []; submit: [payload: DockerCommitRequest] }>();

const repository = ref("");
const tag = ref("latest");
const message = ref("");
const pause = ref(true);
const localError = ref("");

watch(
  () => props.open,
  (open) => {
    if (!open) return;
    repository.value = "";
    tag.value = "latest";
    message.value = "";
    pause.value = true;
    localError.value = "";
  },
  { immediate: true },
);

const REPOSITORY_RE = /^[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*(?::[0-9]+)?$/;
const TAG_RE = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/;

function submit(): void {
  const repo = repository.value.trim();
  if (!REPOSITORY_RE.test(repo) || repo.includes("@")) {
    localError.value = props.t("docker.commitRepositoryRequired");
    return;
  }
  if (!TAG_RE.test(tag.value.trim())) {
    localError.value = props.t("docker.commitTagInvalid");
    return;
  }
  localError.value = "";
  emit("submit", {
    repository: repo,
    tag: tag.value.trim(),
    message: message.value.trim(),
    pause: pause.value,
  });
}
</script>

<template>
  <Dialog :open="props.open" @update:open="(open: boolean) => { if (!open) emit('close'); }">
    <DialogContent class="docker-dialog docker-commit-dialog" @escape-key-down.prevent>
      <div class="docker-dialog-header">
        <div>
          <DialogTitle>{{ props.t("docker.commitTitle") }}</DialogTitle>
          <p class="docker-dialog-description">
            {{ props.t("docker.commitSubtitle", { container: props.containerName }) }}
          </p>
        </div>
        <button type="button" class="icon-button" :title="props.t('docker.cancel')" :aria-label="props.t('docker.cancel')" @click="emit('close')"><X /></button>
      </div>

      <label class="docker-field">
        <span>{{ props.t("docker.commitRepository") }}</span>
        <input v-model="repository" class="docker-input mono" :placeholder="props.t('docker.commitRepositoryPlaceholder')" :disabled="props.busy" data-test="docker-commit-repository" />
      </label>
      <label class="docker-field">
        <span>{{ props.t("docker.commitTag") }}</span>
        <input v-model="tag" class="docker-input mono" :placeholder="'latest'" :disabled="props.busy" data-test="docker-commit-tag" />
      </label>
      <label class="docker-field">
        <span>{{ props.t("docker.commitMessage") }}</span>
        <input v-model="message" class="docker-input" :placeholder="props.t('docker.commitMessagePlaceholder')" :disabled="props.busy" data-test="docker-commit-message" />
      </label>
      <label class="docker-field-check">
        <input v-model="pause" type="checkbox" :disabled="props.busy" data-test="docker-commit-pause" />
        <span>{{ props.t("docker.commitPause") }}</span>
      </label>

      <p v-if="localError || props.error" class="docker-error" role="alert">
        {{ localError || props.t("docker.commitFailed", { error: props.error }) }}
      </p>

      <div class="docker-dialog-actions">
        <button type="button" class="docker-secondary-button" :disabled="props.busy" @click="emit('close')">{{ props.t("docker.cancel") }}</button>
        <button type="button" class="docker-primary-button" :disabled="props.busy" data-test="docker-commit-submit" @click="submit">
          <Loader2 v-if="props.busy" class="spinning" />
          {{ props.t("docker.commitSubmit") }}
        </button>
      </div>
    </DialogContent>
  </Dialog>
</template>

<style scoped>
:global(.docker-commit-dialog) {
  max-width: 500px;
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

.docker-field {
  display: flex;
  flex-direction: column;
  gap: 3px;
  margin-bottom: 8px;
  font-size: 11px;
}

.docker-field-check {
  display: flex;
  align-items: center;
  gap: 6px;
  margin-bottom: 8px;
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
  line-height: 1.45;
  white-space: pre-line;
}

.spinning {
  animation: docker-commit-spin 1s linear infinite;
}

@keyframes docker-commit-spin {
  to {
    transform: rotate(360deg);
  }
}
</style>
