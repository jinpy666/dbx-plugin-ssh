<script setup lang="ts">
import { PackageOpen, X } from "@lucide/vue";
import { workbenchMessage } from "../lib/i18n";
import { formatBytes } from "../lib/format";
import { extractPercent, type ExtractProgress } from "../composables/useExtractJob";

/** 远端解包（整包车道 / 右键解压）的传输面板卡片：后端每 ~2 s 一次心跳，字节为已读归档
 * 位置；服务器无 /proc 时字节未知，只显示「进行中（N 秒）」。取消经 `ssh/exec/cancel`，
 * 远端脚本杀 tar 并清暂存。 */
const props = defineProps<{ locale: string; progress: ExtractProgress }>();
defineEmits<{ cancel: [] }>();

const t = (key: string, values: Record<string, string | number> = {}) => workbenchMessage(props.locale, key, values);
const percent = () => extractPercent(props.progress);
const phaseLabel = () =>
  props.progress.phase === "finalizing" ? t("folderArchive.phaseFinalizing") : props.progress.phase === "extracting" ? t("folderArchive.phaseExtracting") : t("folderArchive.phaseListing");
</script>

<template>
  <article class="transfer-card" data-testid="extract-progress-card">
    <div class="transfer-title">
      <PackageOpen /><span>{{ t("folderArchive.extracting") }}</span>
      <strong v-if="percent() !== undefined">{{ percent() }}%</strong>
      <button class="icon-button" type="button" :title="t('cancel')" :aria-label="t('cancel')" @click="$emit('cancel')"><X /></button>
    </div>
    <progress v-if="percent() !== undefined" :value="percent()" max="100" />
    <progress v-else />
    <div class="transfer-meta">
      <span>{{ phaseLabel() }}</span>
      <span v-if="progress.doneBytes !== undefined && progress.totalBytes">{{ formatBytes(progress.doneBytes) }} / {{ formatBytes(progress.totalBytes) }}</span>
      <span v-else>{{ t("folderArchive.running", { seconds: Math.floor(progress.elapsedMs / 1000) }) }}</span>
    </div>
  </article>
</template>
