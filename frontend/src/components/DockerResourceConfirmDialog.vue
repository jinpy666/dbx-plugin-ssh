<script setup lang="ts">
// 资源删除确认弹窗（镜像/卷/网络）：删除不可撤销，统一走显式确认。
import { Dialog, DialogContent, DialogTitle } from "./ui/dialog";
import { X } from "@lucide/vue";
import { DEFAULT_DOCKER_CLI } from "../lib/dockerEngine";
import type { DockerResourceKind } from "../lib/dockerResources";

export interface DockerResourceRemoval {
  kind: DockerResourceKind;
  id: string;
  label: string;
}

const props = defineProps<{
  t: (key: string, values?: Record<string, string | number>) => string;
  pending: DockerResourceRemoval | null;
  busy: boolean;
  cli: string;
}>();

const emit = defineEmits<{ confirm: [accepted: boolean] }>();

const KIND_LABEL_KEYS: Record<DockerResourceKind, string> = {
  images: "docker.viewImages",
  volumes: "docker.viewVolumes",
  networks: "docker.viewNetworks",
};

function kindLabel(): string {
  return props.pending ? props.t(KIND_LABEL_KEYS[props.pending.kind]) : "";
}
</script>

<template>
  <Dialog :open="!!props.pending" @update:open="(open: boolean) => { if (!open) emit('confirm', false); }">
    <DialogContent class="docker-dialog" @escape-key-down.prevent>
      <div class="docker-dialog-header">
        <DialogTitle>{{ props.t("docker.resourceRemoveConfirmTitle") }}</DialogTitle>
        <button
          type="button"
          class="icon-button"
          :title="props.t('docker.cancel')"
          :aria-label="props.t('docker.cancel')"
          @click="emit('confirm', false)"
        ><X /></button>
      </div>
      <p class="docker-confirm-body mono">
        {{
          props.pending
            ? props.t("docker.resourceRemoveConfirmBody", {
                cli: props.cli || DEFAULT_DOCKER_CLI,
                kind: kindLabel(),
                name: props.pending.label,
              })
            : ""
        }}
      </p>
      <div class="docker-dialog-actions">
        <button type="button" class="docker-secondary-button" :disabled="props.busy" @click="emit('confirm', false)">
          {{ props.t("docker.cancel") }}
        </button>
        <button type="button" class="docker-danger-button" :disabled="props.busy" @click="emit('confirm', true)">
          {{ props.busy ? props.t("docker.actionBusy") : props.t("docker.confirmOk") }}
        </button>
      </div>
    </DialogContent>
  </Dialog>
</template>

<style scoped>
:global(.docker-dialog) {
  max-width: 460px;
}

.docker-dialog-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.docker-confirm-body {
  margin: 10px 0;
  word-break: break-all;
}

.docker-dialog-actions {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
  margin-top: 8px;
}

.docker-secondary-button,
.docker-danger-button {
  border: 1px solid var(--border, rgba(128, 128, 128, 0.35));
  border-radius: var(--radius);
  background: transparent;
  padding: 4px 12px;
  color: inherit;
  font-size: 12px;
  cursor: pointer;
}

.docker-danger-button {
  border-color: var(--danger, #d64545);
  background: var(--danger, #d64545);
  color: #fff;
}

.docker-danger-button:disabled,
.docker-secondary-button:disabled {
  opacity: 0.5;
  cursor: default;
}
</style>
