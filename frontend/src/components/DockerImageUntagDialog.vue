<script setup lang="ts">
// 删除单个镜像标签的确认弹窗：它不删整个镜像，但删掉最后一个标签时
// Docker 会连带删除镜像层，所以仍然走显式确认。
import { Dialog, DialogContent, DialogTitle } from "./ui/dialog";
import { X } from "@lucide/vue";

const props = defineProps<{
  t: (key: string, values?: Record<string, string | number>) => string;
  open: boolean;
  reference: string;
  busy: boolean;
  error: string;
}>();

const emit = defineEmits<{ close: []; confirm: [] }>();
</script>

<template>
  <Dialog :open="props.open" @update:open="(open: boolean) => { if (!open) emit('close'); }">
    <DialogContent class="docker-dialog docker-untag-dialog" @escape-key-down.prevent>
      <div class="docker-dialog-header">
        <div>
          <DialogTitle>{{ props.t("docker.imageUntagTitle") }}</DialogTitle>
          <p class="docker-dialog-description">{{ props.t("docker.imageUntagWarning") }}</p>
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

      <p class="docker-untag-reference mono" data-test="docker-untag-reference">{{ props.reference }}</p>
      <p v-if="props.error" class="docker-error" role="alert">{{ props.error }}</p>

      <div class="docker-dialog-actions">
        <button type="button" class="docker-secondary-button" :disabled="props.busy" @click="emit('close')">
          {{ props.t("docker.cancel") }}
        </button>
        <button
          type="button"
          class="docker-primary-button"
          :disabled="props.busy"
          data-test="docker-untag-confirm"
          @click="emit('confirm')"
        >
          {{ props.t("docker.imageUntagSubmit") }}
        </button>
      </div>
    </DialogContent>
  </Dialog>
</template>

<style scoped>
:global(.docker-untag-dialog) {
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

.docker-untag-reference {
  margin: 0 0 8px;
  word-break: break-all;
  font-size: 11px;
  opacity: 0.8;
}

.docker-error {
  margin: 8px 0 0;
  color: var(--danger, #d64545);
  font-size: 11px;
  line-height: 1.45;
  white-space: pre-line;
}
</style>
