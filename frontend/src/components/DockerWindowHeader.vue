<script setup lang="ts">
// Docker 浮窗页头（自 DockerWindow 抽出以守住单文件行数预算）：标题/连接
// 来源/数量、引擎徽标与设置弹层、刷新/轮询重试、sudo 开关、关闭。数据面
// 全部留在父层，本组件只呈现并抛事件（sudo 开关仅 SSH 目标可用）。
import { ref } from "vue";
import { Loader2, Plus, RefreshCw, X } from "@lucide/vue";
import DockerWhaleLogo from "./DockerWhaleLogo.vue";
import DockerEngineSettingsPopover from "./DockerEngineSettings.vue";
import { Switch } from "./ui/switch";
import type { DockerEngineSettings } from "../lib/dockerEngine";

const props = defineProps<{
  t: (key: string, values?: Record<string, string | number>) => string;
  mode: "ssh" | "local";
  available: boolean | null;
  containerCount: number;
  engineSettings: DockerEngineSettings;
  pollPaused: boolean;
  loading: boolean;
  canCreate: boolean;
}>();

const emit = defineEmits<{
  close: [];
  refresh: [];
  retryPolling: [];
  applySettings: [settings: DockerEngineSettings];
  setSudo: [enabled: boolean];
  create: [];
}>();

const enginePopover = ref<InstanceType<typeof DockerEngineSettingsPopover>>();

function onSudoToggle(value: boolean): void {
  emit("setSudo", value === true);
}
</script>

<template>
  <header class="docker-float-header">
    <DockerWhaleLogo class="docker-float-logo" />
    <strong class="docker-float-title">{{ props.t("docker.title") }}</strong>
    <span v-if="props.mode === 'local'" class="docker-source-badge">{{ props.t("docker.localSource") }}</span>
    <span v-if="props.available && props.containerCount" class="docker-count">{{ props.containerCount }}</span>
    <span class="docker-float-spacer" />
    <button
      v-if="props.canCreate"
      type="button"
      class="icon-button"
      :title="props.t('docker.actionCreate')"
      :aria-label="props.t('docker.actionCreate')"
      data-test="docker-create-open"
      @click="emit('create')"
    >
      <Plus />
    </button>
    <button
      v-if="props.engineSettings.cli"
      type="button"
      class="docker-engine-badge"
      :title="props.t('docker.engineBadge', { cli: props.engineSettings.cli })"
      :aria-label="props.t('docker.engineBadge', { cli: props.engineSettings.cli })"
      @click="enginePopover?.toggle()"
    >
      {{ props.engineSettings.cli }}
    </button>
    <button
      v-if="props.pollPaused"
      type="button"
      class="docker-link-button"
      :title="props.t('docker.pollStopped')"
      :aria-label="props.t('docker.pollStopped')"
      @click="emit('retryPolling')"
    >
      {{ props.t("docker.refresh") }}
    </button>
    <button v-else type="button" class="icon-button" :title="props.t('docker.refresh')" :aria-label="props.t('docker.refresh')" @click="emit('refresh')">
      <Loader2 v-if="props.loading" class="spinning" />
      <RefreshCw v-else />
    </button>
    <label
      class="docker-sudo-label"
      :title="props.mode === 'local' ? props.t('docker.sudoModeLocal') : props.t('docker.sudoModeHint')"
    >
      <Switch
        size="sm"
        :model-value="props.mode === 'ssh' && props.engineSettings.sudo"
        :disabled="props.mode !== 'ssh'"
        :aria-label="props.t('docker.sudoMode')"
        @update:model-value="onSudoToggle"
      />
      <span>{{ props.t("docker.sudoMode") }}</span>
    </label>
    <button
      type="button"
      class="icon-button docker-float-close"
      :title="props.t('docker.close')"
      :aria-label="props.t('docker.close')"
      data-test="docker-float-close"
      @click="emit('close')"
    >
      <X />
    </button>
    <DockerEngineSettingsPopover
      ref="enginePopover"
      :t="props.t"
      :settings="props.engineSettings"
      @apply="(settings: DockerEngineSettings) => emit('applySettings', settings)"
    />
  </header>
</template>

<style scoped>
.docker-float-header {
  display: flex;
  min-height: 36px;
  flex: 0 0 auto;
  align-items: center;
  gap: 6px;
  border-bottom: 1px solid var(--border);
  padding: 3px 4px 3px 10px;
}

.docker-float-logo {
  width: 16px;
  height: 16px;
  flex: 0 0 16px;
  color: #2496ed;
}

.docker-float-title {
  font-size: 12px;
  font-weight: 600;
}

.docker-float-spacer {
  flex: 1 1 auto;
}

.docker-count {
  font-size: 11px;
  opacity: 0.65;
}

.docker-source-badge,
.docker-engine-badge {
  border: none;
  border-radius: 8px;
  background: rgba(90, 140, 220, 0.22);
  padding: 0 6px;
  color: inherit;
  font: inherit;
  font-size: 10px;
  line-height: 16px;
  white-space: nowrap;
}

.docker-engine-badge {
  cursor: pointer;
}

.docker-sudo-label {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  font-size: 10px;
  white-space: nowrap;
  opacity: 0.8;
}

.docker-link-button {
  border: none;
  background: none;
  padding: 2px;
  color: inherit;
  font-size: 12px;
  text-decoration: underline;
  cursor: pointer;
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
