<script setup lang="ts">
// 容器创建弹窗（对齐参考 Docker 工作台的表单子集）：名称/镜像/命令/环境变量/
// 端口/挂载/网络/重启策略/创建后启动。每行一项，解析在 lib/dockerCreate，
// 最终安全校验与执行在 sidecar。
import { computed, ref, watch } from "vue";
import { Dialog, DialogContent, DialogTitle } from "./ui/dialog";
import { X } from "@lucide/vue";
import { useDockerResources } from "../composables/useDockerResources";
import {
  DEFAULT_DOCKER_CREATE_DRAFT,
  buildDockerCreateRequest,
  type DockerCreateContainerRequest,
  type DockerCreateDraft,
} from "../lib/dockerCreate";
import type { DockerNetworkRow } from "../lib/dockerResources";

const props = defineProps<{
  t: (key: string, values?: Record<string, string | number>) => string;
  open: boolean;
  busy: boolean;
  error: string;
  params: () => Record<string, unknown>;
}>();

const emit = defineEmits<{ close: []; submit: [request: DockerCreateContainerRequest] }>();

const draft = ref<DockerCreateDraft>({ ...DEFAULT_DOCKER_CREATE_DRAFT });
const localError = ref("");

const { items } = useDockerResources({
  kind: () => "networks",
  params: props.params,
  enabled: () => props.open,
});

const networkNames = computed(() =>
  items.value
    .map((row) => (row as DockerNetworkRow).name)
    .filter(Boolean)
    .sort((left, right) => left.localeCompare(right)),
);

watch(
  () => props.open,
  (open) => {
    if (!open) return;
    draft.value = { ...DEFAULT_DOCKER_CREATE_DRAFT };
    localError.value = "";
  },
);

function submit(): void {
  const parsed = buildDockerCreateRequest(draft.value);
  if (!parsed.request) {
    localError.value = parsed.errors.join("\n");
    return;
  }
  localError.value = "";
  emit("submit", parsed.request);
}
</script>

<template>
  <Dialog :open="props.open" @update:open="(open: boolean) => { if (!open) emit('close'); }">
    <DialogContent class="docker-dialog docker-create-dialog" @escape-key-down.prevent>
      <div class="docker-dialog-header">
        <div>
          <DialogTitle>{{ props.t("docker.createTitle") }}</DialogTitle>
          <p class="docker-dialog-description">{{ props.t("docker.createSubtitle") }}</p>
        </div>
        <button type="button" class="icon-button" :title="props.t('docker.cancel')" :aria-label="props.t('docker.cancel')" @click="emit('close')">
          <X />
        </button>
      </div>

      <div class="docker-create-grid">
        <label class="docker-field">
          <span>{{ props.t("docker.createName") }}</span>
          <input v-model="draft.name" class="docker-input mono" :placeholder="props.t('docker.createNamePlaceholder')" :disabled="props.busy" data-test="docker-create-name" />
        </label>
        <label class="docker-field">
          <span>{{ props.t("docker.createImage") }}</span>
          <input v-model="draft.image" class="docker-input mono" :placeholder="props.t('docker.createImagePlaceholder')" :disabled="props.busy" data-test="docker-create-image" />
        </label>
        <label class="docker-field docker-create-wide">
          <span>{{ props.t("docker.createCommand") }}</span>
          <textarea v-model="draft.command" class="docker-textarea mono" rows="3" :placeholder="props.t('docker.createCommandPlaceholder')" :disabled="props.busy" />
        </label>
        <label class="docker-field docker-create-wide">
          <span>{{ props.t("docker.createEnvironment") }}</span>
          <textarea v-model="draft.environment" class="docker-textarea mono" rows="3" :placeholder="props.t('docker.createEnvironmentPlaceholder')" :disabled="props.busy" />
        </label>
        <label class="docker-field">
          <span>{{ props.t("docker.createPorts") }}</span>
          <textarea v-model="draft.ports" class="docker-textarea mono" rows="3" :placeholder="props.t('docker.createPortsPlaceholder')" :disabled="props.busy" />
        </label>
        <label class="docker-field">
          <span>{{ props.t("docker.createMounts") }}</span>
          <textarea v-model="draft.mounts" class="docker-textarea mono" rows="3" :placeholder="props.t('docker.createMountsPlaceholder')" :disabled="props.busy" />
        </label>
        <label class="docker-field">
          <span>{{ props.t("docker.createNetwork") }}</span>
          <select v-model="draft.network" class="docker-select" :disabled="props.busy">
            <option value="">{{ props.t("docker.createDefaultNetwork") }}</option>
            <option v-for="name in networkNames" :key="name" :value="name">{{ name }}</option>
          </select>
        </label>
        <label class="docker-field">
          <span>{{ props.t("docker.createRestart") }}</span>
          <select v-model="draft.restartPolicy" class="docker-select" :disabled="props.busy">
            <option value="no">no</option>
            <option value="always">always</option>
            <option value="unless-stopped">unless-stopped</option>
            <option value="on-failure">on-failure</option>
          </select>
        </label>
      </div>

      <label class="docker-check">
        <input v-model="draft.start" type="checkbox" :disabled="props.busy" />
        <span>{{ props.t("docker.createStart") }}</span>
      </label>
      <p class="docker-create-hint">{{ props.t("docker.createHint") }}</p>
      <p v-if="localError || props.error" class="docker-error" role="alert" data-test="docker-create-error">
        {{ localError || props.error }}
      </p>

      <div class="docker-dialog-actions">
        <button type="button" class="docker-secondary-button" :disabled="props.busy" @click="emit('close')">
          {{ props.t("docker.cancel") }}
        </button>
        <button type="button" class="docker-primary-button" :disabled="props.busy" data-test="docker-create-submit" @click="submit">
          {{ props.busy ? props.t("docker.actionBusy") : props.t("docker.createSubmit") }}
        </button>
      </div>
    </DialogContent>
  </Dialog>
</template>

<style scoped>
:global(.docker-create-dialog) {
  max-width: 720px;
}

.docker-dialog-header {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 8px;
}

.docker-dialog-description {
  margin: 4px 0 0;
  color: var(--muted-foreground);
  font-size: 11px;
  line-height: 1.5;
}

.docker-create-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 8px;
  margin-top: 10px;
}

.docker-create-wide {
  grid-column: 1 / -1;
}

.docker-field {
  display: flex;
  min-width: 0;
  flex-direction: column;
  gap: 3px;
  font-size: 11px;
}

.docker-input,
.docker-textarea,
.docker-select {
  width: 100%;
  min-width: 0;
  border: 1px solid var(--border);
  border-radius: var(--radius-control);
  background: transparent;
  padding: 5px 8px;
  color: inherit;
  font: inherit;
}

.docker-textarea {
  resize: vertical;
  line-height: 1.45;
}

.docker-check {
  display: flex;
  align-items: center;
  gap: 6px;
  margin-top: 10px;
  font-size: 11px;
}

.docker-create-hint {
  margin: 6px 0 0;
  color: var(--muted-foreground);
  font-size: 10px;
  line-height: 1.5;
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
