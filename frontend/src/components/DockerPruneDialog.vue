<script setup lang="ts">
// 清理确认弹窗：展示 `docker/prune/preview` 的目标清单与可回收空间，
// 确认后由父层（useDockerPrune）执行 `docker/prune/apply`。
// 本组件只呈现：预览加载/失败/不可用、执行中、执行结果都在父层状态里。
import { Loader2, X } from "@lucide/vue";
import DockerLoadingBlock from "./DockerLoadingBlock.vue";
import { Dialog, DialogContent, DialogTitle } from "./ui/dialog";
import {
  dockerPruneTargetLabelKey,
  type DockerPrunePreview,
  type DockerPruneTarget,
} from "../lib/dockerPrune";

const props = defineProps<{
  t: (key: string, values?: Record<string, string | number>) => string;
  open: boolean;
  target: DockerPruneTarget | null;
  preview: DockerPrunePreview | null;
  loading: boolean;
  applying: boolean;
  error: string;
  reclaimed: string;
}>();

const emit = defineEmits<{ close: []; apply: [] }>();

function targetLabel(): string {
  return props.target ? props.t(dockerPruneTargetLabelKey(props.target)) : "";
}
</script>

<template>
  <Dialog :open="props.open" @update:open="(open: boolean) => { if (!open) emit('close'); }">
    <DialogContent class="docker-dialog docker-prune-dialog" @escape-key-down.prevent>
      <div class="docker-dialog-header">
        <div>
          <DialogTitle>{{ props.t("docker.prunePreviewTitle", { target: targetLabel() }) }}</DialogTitle>
          <p class="docker-dialog-description">{{ props.t("docker.pruneWarning") }}</p>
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

      <p v-if="props.error" class="docker-error" role="alert">{{ props.error }}</p>

      <p v-else-if="props.preview && !props.preview.available" class="docker-empty docker-unavailable">
        <span>{{ props.t("docker.pruneUnavailable") }}</span>
        <span v-if="props.preview.needsSudo">{{ props.t("docker.pruneNeedsSudo") }}</span>
      </p>

      <DockerLoadingBlock v-else-if="props.loading" :t="props.t" label-key="docker.resourceLoading" compact />

      <template v-else-if="props.preview">
        <div class="docker-prune-meta">
          <span>{{ props.t("docker.pruneCount", { count: props.preview.count }) }}</span>
          <span>
            {{ props.t("docker.pruneReclaimable") }}
            <strong>{{ props.preview.reclaimable }}</strong>
          </span>
        </div>

        <p v-if="props.reclaimed" class="docker-prune-applied" data-test="docker-prune-applied">
          {{ props.t("docker.pruneApplied", { size: props.reclaimed }) }}
        </p>

        <p v-else-if="!props.preview.items.length" class="docker-empty" data-test="docker-prune-empty">
          {{ props.t("docker.pruneEmpty") }}
        </p>

        <ul v-else class="docker-prune-items" data-test="docker-prune-items">
          <li v-for="item in props.preview.items" :key="item.id" :title="item.id">
            <strong class="mono">{{ item.label }}</strong>
            <span v-if="item.detail">{{ item.detail }}</span>
          </li>
        </ul>
      </template>

      <div class="docker-dialog-actions">
        <button type="button" class="docker-secondary-button" :disabled="props.applying" @click="emit('close')">
          {{ props.reclaimed ? props.t("docker.pruneDone") : props.t("docker.cancel") }}
        </button>
        <button
          type="button"
          class="docker-primary-button docker-prune-confirm"
          :disabled="props.applying || props.loading || !props.preview?.available || !!props.reclaimed"
          data-test="docker-prune-confirm"
          @click="emit('apply')"
        >
          <Loader2 v-if="props.applying" class="spinning" />
          {{ props.t("docker.pruneConfirm") }}
        </button>
      </div>
    </DialogContent>
  </Dialog>
</template>

<style scoped>
:global(.docker-prune-dialog) {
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

.docker-prune-meta {
  display: flex;
  justify-content: space-between;
  gap: 8px;
  border-bottom: 1px solid var(--border);
  padding: 4px 0 6px;
  font-size: 11px;
  opacity: 0.85;
}

.docker-prune-items {
  display: flex;
  max-height: 260px;
  flex-direction: column;
  gap: 3px;
  margin: 6px 0 0;
  padding: 0;
  overflow: auto;
  list-style: none;
  font-size: 11px;
}

.docker-prune-items li {
  display: flex;
  justify-content: space-between;
  gap: 10px;
  border-bottom: 1px solid color-mix(in srgb, currentColor 8%, transparent);
  padding: 3px 2px;
}

.docker-prune-items strong {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.docker-prune-items span {
  flex: 0 0 auto;
  opacity: 0.65;
}

.docker-prune-applied {
  margin: 8px 0 0;
  color: var(--success, #2f9e44);
  font-size: 11px;
}

.docker-prune-confirm {
  display: inline-flex;
  align-items: center;
  gap: 5px;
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

.docker-unavailable {
  align-items: flex-start;
  flex-direction: column;
  gap: 4px;
  opacity: 1;
}

.spinning {
  animation: docker-prune-spin 1s linear infinite;
}

@keyframes docker-prune-spin {
  to {
    transform: rotate(360deg);
  }
}
</style>
