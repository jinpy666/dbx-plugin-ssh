<script setup lang="ts">
// 卷/网络创建弹窗：只负责表单与即时校验，RPC/刷新/错误态由父层承担。
// 镜像不在这里创建（走镜像页的 pull/tag）。
import { computed, ref, watch } from "vue";
import { Dialog, DialogContent, DialogTitle } from "./ui/dialog";
import { Loader2, X } from "@lucide/vue";
import {
  buildDockerResourceCreateRequest,
  emptyDockerResourceCreateDraft,
  validateDockerResourceCreate,
  type DockerCreatableKind,
  type DockerResourceCreateRequest,
} from "../lib/dockerResourceCreate";

const props = defineProps<{
  t: (key: string, values?: Record<string, string | number>) => string;
  open: boolean;
  kind: DockerCreatableKind;
  busy: boolean;
  error: string;
}>();

const emit = defineEmits<{ close: []; submit: [request: DockerResourceCreateRequest] }>();

const draft = ref(emptyDockerResourceCreateDraft(props.kind));
const touched = ref(false);

watch(
  () => [props.open, props.kind] as const,
  ([open]) => {
    if (!open) return;
    draft.value = emptyDockerResourceCreateDraft(props.kind);
    touched.value = false;
  },
  { immediate: true },
);

const issues = computed(() => validateDockerResourceCreate(props.kind, draft.value));
const firstIssue = computed(() => {
  if (!touched.value || !issues.value.length) return "";
  const issue = issues.value[0];
  return props.t(issue.key, issue.values);
});

function submit(): void {
  touched.value = true;
  const request = buildDockerResourceCreateRequest(props.kind, draft.value);
  if (!request) return;
  emit("submit", request);
}
</script>

<template>
  <Dialog :open="props.open" @update:open="(open: boolean) => { if (!open) emit('close'); }">
    <DialogContent class="docker-dialog docker-resource-create-dialog" @escape-key-down.prevent>
      <div class="docker-dialog-header">
        <div>
          <DialogTitle>
            {{ props.t("docker.resourceCreateTitle", { resource: props.t(props.kind === "volumes" ? "docker.viewVolumes" : "docker.viewNetworks") }) }}
          </DialogTitle>
          <p class="docker-dialog-description">{{ props.t("docker.resourceCreateHint") }}</p>
        </div>
        <button
          type="button"
          class="icon-button"
          :title="props.t('docker.cancel')"
          :aria-label="props.t('docker.cancel')"
          @click="emit('close')"
        >
          <X />
        </button>
      </div>

      <label class="docker-field">
        <span>{{ props.t("docker.resourceCreateName") }}</span>
        <input
          v-model="draft.name"
          class="docker-input mono"
          :placeholder="props.t('docker.resourceCreateNamePlaceholder')"
          :disabled="props.busy"
          data-test="docker-resource-create-name"
          @keydown.enter.prevent="submit"
        />
      </label>

      <label class="docker-field">
        <span>{{ props.t("docker.resourceCreateDriver") }}</span>
        <input
          v-model="draft.driver"
          class="docker-input mono"
          :placeholder="props.t('docker.resourceCreateDriverPlaceholder')"
          :disabled="props.busy"
          data-test="docker-resource-create-driver"
        />
      </label>

      <label v-if="props.kind === 'networks'" class="docker-field-check">
        <input v-model="draft.internal" type="checkbox" :disabled="props.busy" data-test="docker-resource-create-internal" />
        <span>{{ props.t("docker.resourceCreateInternal") }}</span>
      </label>

      <label class="docker-field">
        <span>{{ props.t("docker.resourceCreateLabels") }}</span>
        <textarea
          v-model="draft.labels"
          class="docker-input mono docker-textarea"
          rows="3"
          :placeholder="props.t('docker.resourceCreateLabelsPlaceholder')"
          :disabled="props.busy"
          data-test="docker-resource-create-labels"
        />
      </label>

      <p v-if="firstIssue || props.error" class="docker-error" role="alert">
        {{ firstIssue || props.t("docker.resourceCreateFailed", { error: props.error }) }}
      </p>

      <div class="docker-dialog-actions">
        <button type="button" class="docker-secondary-button" :disabled="props.busy" @click="emit('close')">
          {{ props.t("docker.cancel") }}
        </button>
        <button
          type="button"
          class="docker-primary-button"
          :disabled="props.busy"
          data-test="docker-resource-create-submit"
          @click="submit"
        >
          <Loader2 v-if="props.busy" class="spinning" />
          {{ props.t("docker.resourceCreateSubmit") }}
        </button>
      </div>
    </DialogContent>
  </Dialog>
</template>

<style scoped>
:global(.docker-resource-create-dialog) {
  max-width: 520px;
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

.docker-textarea {
  resize: vertical;
}

.docker-error {
  max-height: 120px;
  margin: 8px 0 0;
  color: var(--danger, #d64545);
  font-size: 11px;
  line-height: 1.45;
  overflow: auto;
  white-space: pre-line;
}

.spinning {
  animation: docker-create-spin 1s linear infinite;
}

@keyframes docker-create-spin {
  to {
    transform: rotate(360deg);
  }
}
</style>
