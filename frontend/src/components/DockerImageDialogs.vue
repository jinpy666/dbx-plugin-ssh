<script setup lang="ts">
// 镜像操作弹窗：拉取 / 打标签 / 层历史。RPC 与加载状态由父层
// （useDockerImages）承担，本组件只收输入并抛事件。
import { ref, watch } from "vue";
import { Dialog, DialogContent, DialogTitle } from "./ui/dialog";
import { Loader2, RefreshCw, X } from "@lucide/vue";
import {
  formatImageLayerSize,
  isTagTarget,
  type DockerImageLayer,
} from "../lib/dockerImages";

export type DockerImageDialogMode = "pull" | "tag" | "history" | "push" | "save";

const props = defineProps<{
  t: (key: string, values?: Record<string, string | number>) => string;
  mode: DockerImageDialogMode | null;
  /** tag/history/push/save 的源镜像（id 或 reference）。 */
  image: string;
  /** push 的初始引用（行上的第一个 repo:tag）。 */
  reference?: string;
  busy: boolean;
  error: string;
  layers: readonly DockerImageLayer[];
}>();

const emit = defineEmits<{
  close: [];
  submitPull: [image: string];
  submitTag: [target: string];
  submitPush: [reference: string];
  submitExport: [path: string];
  loadHistory: [image: string];
}>();

const pullImage = ref("");
const tagTarget = ref("");
const pushReference = ref("");
const exportPath = ref("");
const localError = ref("");

watch(
  () => [props.mode, props.image],
  () => {
    localError.value = "";
    tagTarget.value = "";
    if (props.mode === "push") pushReference.value = props.reference || "";
    if (props.mode === "save") exportPath.value = "";
    if (props.mode === "history" && props.image) emit("loadHistory", props.image);
  },
);

function submitPull(): void {
  const value = pullImage.value.trim();
  if (!value) {
    localError.value = props.t("docker.imagePullRequired");
    return;
  }
  localError.value = "";
  emit("submitPull", value);
}

function submitTag(): void {
  const value = tagTarget.value.trim();
  if (!isTagTarget(value)) {
    localError.value = props.t("docker.imageTagRequired");
    return;
  }
  localError.value = "";
  emit("submitTag", value);
}

function submitPush(): void {
  const value = pushReference.value.trim();
  if (!value || value.includes("@")) {
    localError.value = props.t("docker.imagePushRequired");
    return;
  }
  localError.value = "";
  emit("submitPush", value);
}

function submitExport(): void {
  const value = exportPath.value.trim();
  if (!value.startsWith("/") || !value.toLowerCase().endsWith(".tar")) {
    localError.value = props.t("docker.imageExportPathRequired");
    return;
  }
  localError.value = "";
  emit("submitExport", value);
}

function shortId(id: string): string {
  const value = id.startsWith("sha256:") ? id.slice("sha256:".length) : id;
  return value.slice(0, 12);
}
</script>

<template>
  <Dialog :open="props.mode === 'pull'" @update:open="(open: boolean) => { if (!open) emit('close'); }">
    <DialogContent class="docker-dialog docker-image-dialog" @escape-key-down.prevent>
      <div class="docker-dialog-header">
        <div>
          <DialogTitle>{{ props.t("docker.imagePullTitle") }}</DialogTitle>
          <p class="docker-dialog-description">{{ props.t("docker.imagePullSubtitle") }}</p>
        </div>
        <button type="button" class="icon-button" :title="props.t('docker.cancel')" :aria-label="props.t('docker.cancel')" @click="emit('close')"><X /></button>
      </div>
      <label class="docker-field">
        <span>{{ props.t("docker.imagePullImage") }}</span>
        <input v-model="pullImage" class="docker-input mono" :placeholder="props.t('docker.imagePullPlaceholder')" :disabled="props.busy" data-test="docker-image-pull-input" @keydown.enter.prevent="submitPull" />
      </label>
      <p v-if="localError || props.error" class="docker-error" role="alert">{{ localError || props.error }}</p>
      <div class="docker-dialog-actions">
        <button type="button" class="docker-secondary-button" :disabled="props.busy" @click="emit('close')">{{ props.t("docker.cancel") }}</button>
        <button type="button" class="docker-primary-button" :disabled="props.busy" data-test="docker-image-pull-submit" @click="submitPull">
          {{ props.busy ? props.t("docker.actionBusy") : props.t("docker.imagePullSubmit") }}
        </button>
      </div>
    </DialogContent>
  </Dialog>

  <Dialog :open="props.mode === 'tag'" @update:open="(open: boolean) => { if (!open) emit('close'); }">
    <DialogContent class="docker-dialog docker-image-dialog" @escape-key-down.prevent>
      <div class="docker-dialog-header">
        <div>
          <DialogTitle>{{ props.t("docker.imageTagTitle") }}</DialogTitle>
          <p class="docker-dialog-description">{{ props.t("docker.imageTagSubtitle") }}</p>
        </div>
        <button type="button" class="icon-button" :title="props.t('docker.cancel')" :aria-label="props.t('docker.cancel')" @click="emit('close')"><X /></button>
      </div>
      <p class="docker-image-source mono" :title="props.image">{{ props.image }}</p>
      <label class="docker-field">
        <span>{{ props.t("docker.imageTagTarget") }}</span>
        <input v-model="tagTarget" class="docker-input mono" :placeholder="props.t('docker.imageTagPlaceholder')" :disabled="props.busy" data-test="docker-image-tag-input" @keydown.enter.prevent="submitTag" />
      </label>
      <p v-if="localError || props.error" class="docker-error" role="alert">{{ localError || props.error }}</p>
      <div class="docker-dialog-actions">
        <button type="button" class="docker-secondary-button" :disabled="props.busy" @click="emit('close')">{{ props.t("docker.cancel") }}</button>
        <button type="button" class="docker-primary-button" :disabled="props.busy" data-test="docker-image-tag-submit" @click="submitTag">
          {{ props.busy ? props.t("docker.actionBusy") : props.t("docker.imageTagSubmit") }}
        </button>
      </div>
    </DialogContent>
  </Dialog>

  <Dialog :open="props.mode === 'history'" @update:open="(open: boolean) => { if (!open) emit('close'); }">
    <DialogContent class="docker-dialog docker-image-dialog docker-image-history" @escape-key-down.prevent>
      <div class="docker-dialog-header">
        <div>
          <DialogTitle>{{ props.t("docker.imageHistoryTitle") }}</DialogTitle>
          <p class="docker-dialog-description mono">{{ props.image }}</p>
        </div>
        <div class="docker-image-history-actions">
          <button type="button" class="icon-button" :title="props.t('docker.refresh')" :aria-label="props.t('docker.refresh')" :disabled="props.busy" @click="emit('loadHistory', props.image)">
            <Loader2 v-if="props.busy" class="spinning" />
            <RefreshCw v-else />
          </button>
          <button type="button" class="icon-button" :title="props.t('docker.cancel')" :aria-label="props.t('docker.cancel')" @click="emit('close')"><X /></button>
        </div>
      </div>
      <p v-if="props.error" class="docker-error" role="alert">{{ props.t("docker.imageHistoryFailed", { error: props.error }) }}</p>
      <p v-else-if="props.busy && !props.layers.length" class="docker-empty"><Loader2 class="spinning" />{{ props.t("docker.imageHistoryLoading") }}</p>
      <p v-else-if="!props.layers.length" class="docker-empty">{{ props.t("docker.imageHistoryEmpty") }}</p>
      <div v-else class="docker-image-history-scroll">
        <table class="docker-image-history-table" data-test="docker-image-history-table">
          <thead>
            <tr>
              <th>{{ props.t("docker.imageLayerId") }}</th>
              <th>{{ props.t("docker.imageLayerCreated") }}</th>
              <th>{{ props.t("docker.imageLayerCreatedBy") }}</th>
              <th>{{ props.t("docker.imageLayerSize") }}</th>
              <th>{{ props.t("docker.imageLayerComment") }}</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="(layer, index) in props.layers" :key="`${layer.id}-${index}`">
              <td class="mono" :title="layer.id">{{ shortId(layer.id) }}</td>
              <td class="mono">{{ layer.createdAt }}</td>
              <td class="mono docker-image-layer-command" :title="layer.createdBy">{{ layer.createdBy }}</td>
              <td>{{ formatImageLayerSize(layer) }}</td>
              <td class="docker-image-layer-comment" :title="layer.comment">{{ layer.comment || "—" }}</td>
            </tr>
          </tbody>
        </table>
      </div>
    </DialogContent>
  </Dialog>

  <Dialog :open="props.mode === 'push'" @update:open="(open: boolean) => { if (!open) emit('close'); }">
    <DialogContent class="docker-dialog docker-image-dialog" @escape-key-down.prevent>
      <div class="docker-dialog-header">
        <div>
          <DialogTitle>{{ props.t("docker.imagePushTitle") }}</DialogTitle>
          <p class="docker-dialog-description">{{ props.t("docker.imagePushSubtitle") }}</p>
        </div>
        <button type="button" class="icon-button" :title="props.t('docker.cancel')" :aria-label="props.t('docker.cancel')" @click="emit('close')"><X /></button>
      </div>
      <label class="docker-field">
        <span>{{ props.t("docker.imagePushReference") }}</span>
        <input v-model="pushReference" class="docker-input mono" :placeholder="props.t('docker.imagePushPlaceholder')" :disabled="props.busy" data-test="docker-image-push-input" @keydown.enter.prevent="submitPush" />
      </label>
      <p v-if="localError || props.error" class="docker-error" role="alert">{{ localError || props.error }}</p>
      <div class="docker-dialog-actions">
        <button type="button" class="docker-secondary-button" :disabled="props.busy" @click="emit('close')">{{ props.t("docker.cancel") }}</button>
        <button type="button" class="docker-primary-button" :disabled="props.busy" data-test="docker-image-push-submit" @click="submitPush">
          {{ props.t("docker.imagePushSubmit") }}
        </button>
      </div>
    </DialogContent>
  </Dialog>

  <Dialog :open="props.mode === 'save'" @update:open="(open: boolean) => { if (!open) emit('close'); }">
    <DialogContent class="docker-dialog docker-image-dialog" @escape-key-down.prevent>
      <div class="docker-dialog-header">
        <div>
          <DialogTitle>{{ props.t("docker.imageExportTitle") }}</DialogTitle>
          <p class="docker-dialog-description">{{ props.t("docker.imageExportSubtitle") }}</p>
        </div>
        <button type="button" class="icon-button" :title="props.t('docker.cancel')" :aria-label="props.t('docker.cancel')" @click="emit('close')"><X /></button>
      </div>
      <p class="docker-image-source mono" :title="props.image">{{ props.image }}</p>
      <label class="docker-field">
        <span>{{ props.t("docker.imageExportPath") }}</span>
        <input v-model="exportPath" class="docker-input mono" :placeholder="props.t('docker.imageExportPathPlaceholder')" :disabled="props.busy" data-test="docker-image-export-path" @keydown.enter.prevent="submitExport" />
      </label>
      <p v-if="localError || props.error" class="docker-error" role="alert">{{ localError || props.error }}</p>
      <div class="docker-dialog-actions">
        <button type="button" class="docker-secondary-button" :disabled="props.busy" @click="emit('close')">{{ props.t("docker.cancel") }}</button>
        <button type="button" class="docker-primary-button" :disabled="props.busy" data-test="docker-image-export-submit" @click="submitExport">
          {{ props.t("docker.imageExportSubmit") }}
        </button>
      </div>
    </DialogContent>
  </Dialog>
</template>

<style scoped>
:global(.docker-image-dialog) {
  max-width: 560px;
}

:global(.docker-image-history) {
  max-width: 860px;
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

.docker-image-source {
  margin: 0 0 10px;
  word-break: break-all;
  font-size: 11px;
  opacity: 0.75;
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
  max-height: 120px;
  margin: 8px 0 0;
  color: var(--danger, #d64545);
  font-size: 11px;
  line-height: 1.45;
  overflow: auto;
  white-space: pre-line;
}

.docker-empty {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 10px 12px;
  font-size: 12px;
  opacity: 0.65;
}

.docker-image-history-actions {
  display: inline-flex;
  gap: 2px;
}

.docker-image-history-scroll {
  max-height: 55vh;
  overflow: auto;
  margin-top: 4px;
}

.docker-image-history-table {
  width: 100%;
  border-collapse: collapse;
  font-size: 10.5px;
}

.docker-image-history-table th {
  position: sticky;
  top: 0;
  z-index: 1;
  background: var(--popover);
  border-bottom: 1px solid var(--border);
  padding: 5px 6px;
  text-align: left;
  font-weight: 600;
  white-space: nowrap;
  opacity: 0.72;
}

.docker-image-history-table td {
  border-bottom: 1px solid color-mix(in srgb, currentColor 8%, transparent);
  padding: 4px 6px;
  vertical-align: top;
}

.docker-image-layer-command {
  max-width: 340px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.docker-image-layer-comment {
  max-width: 180px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  opacity: 0.75;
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

.spinning {
  animation: docker-spin 1s linear infinite;
}

@keyframes docker-spin {
  to {
    transform: rotate(360deg);
  }
}
</style>
