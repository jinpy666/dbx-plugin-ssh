<script setup lang="ts">
// 选中容器详情外壳（自参考实现 RemoteX 的 ContainerDetailPane 学形）：
// 页头 = 容器名 + 状态徽标 + 日志/文件/终端/资源页签 + 收起详情按钮。
// 页签内容由 DockerWindow 以 slot 传入（日志流/文件面板/PTY/指标各自自治），
// 本组件只持呈现契约；activeTab 由父层持有，容器切换/轮询刷新不重置页签。
import { Activity, Box, FolderOpen, ScrollText, Terminal, X } from "@lucide/vue";
import type { Component } from "vue";
import type { DockerContainerRow } from "./DockerContainerList.vue";
import { dockerStateClass } from "../lib/dockerState";

export type DockerDetailTab = "logs" | "files" | "terminal" | "monitor";

const props = defineProps<{
  t: (key: string, values?: Record<string, string | number>) => string;
  container: DockerContainerRow;
  activeTab: DockerDetailTab;
}>();

const emit = defineEmits<{
  "update:activeTab": [tab: DockerDetailTab];
  /** 页头 X：只收起详情；浮窗整体关闭由 DockerWindow 页头负责。 */
  close: [];
}>();

const TABS: Array<{ id: DockerDetailTab; label: string; icon: Component }> = [
  { id: "logs", label: "docker.actionLogs", icon: ScrollText },
  { id: "files", label: "docker.filesTabFiles", icon: FolderOpen },
  { id: "terminal", label: "docker.terminalTabTerminal", icon: Terminal },
  { id: "monitor", label: "docker.statsTitle", icon: Activity },
];

function selectTab(tab: DockerDetailTab): void {
  emit("update:activeTab", tab);
}

/** 页签键盘导航（WAI-ARIA tabs 模式）：左右方向键循环切换。 */
function onTablistKeydown(event: KeyboardEvent): void {
  const step = event.key === "ArrowRight" ? 1 : event.key === "ArrowLeft" ? -1 : 0;
  if (!step) return;
  event.preventDefault();
  const index = TABS.findIndex((tab) => tab.id === props.activeTab);
  const next = TABS[(index + step + TABS.length) % TABS.length];
  emit("update:activeTab", next.id);
}

const displayName = (container: DockerContainerRow): string =>
  container.name || container.id.slice(0, 12);
</script>

<template>
  <section class="docker-detail">
    <header class="docker-detail-head">
      <span class="docker-detail-logo" aria-hidden="true"><Box /></span>
      <strong class="docker-detail-name mono" :title="props.container.name || props.container.id">{{ displayName(props.container) }}</strong>
      <span class="docker-badge" :class="dockerStateClass(props.container.state)">{{ props.container.state }}</span>
      <div
        class="docker-detail-tabs"
        role="tablist"
        :aria-label="props.t('docker.title')"
        @keydown="onTablistKeydown"
      >
        <button
          v-for="tab in TABS"
          :key="tab.id"
          type="button"
          role="tab"
          class="docker-detail-tab"
          :class="{ 'is-active': props.activeTab === tab.id }"
          :aria-selected="props.activeTab === tab.id"
          :tabindex="props.activeTab === tab.id ? 0 : -1"
          :data-test="`docker-detail-tab-${tab.id}`"
          @click="selectTab(tab.id)"
        >
          <component :is="tab.icon" :size="13" />
          <span>{{ props.t(tab.label) }}</span>
        </button>
      </div>
      <button
        type="button"
        class="icon-button docker-detail-close"
        :title="props.t('docker.close')"
        :aria-label="props.t('docker.close')"
        data-test="docker-detail-close"
        @click="emit('close')"
      >
        <X />
      </button>
    </header>
    <div class="docker-detail-body">
      <div v-show="props.activeTab === 'logs'" class="docker-detail-page" data-page="logs">
        <slot name="logs" />
      </div>
      <div v-show="props.activeTab === 'files'" class="docker-detail-page" data-page="files">
        <slot name="files" />
      </div>
      <div v-show="props.activeTab === 'terminal'" class="docker-detail-page" data-page="terminal">
        <slot name="terminal" />
      </div>
      <div v-show="props.activeTab === 'monitor'" class="docker-detail-page" data-page="monitor">
        <slot name="monitor" />
      </div>
    </div>
  </section>
</template>

<style scoped>
.docker-detail {
  /* 容器宽度查询：分栏拖到 70% 时详情只剩 ~300px，页头/监控页按此收窄。 */
  container-type: inline-size;
  display: flex;
  min-width: 0;
  min-height: 0;
  flex: 1 1 auto;
  flex-direction: column;
  overflow: hidden;
}

.docker-detail-head {
  display: flex;
  min-height: 40px;
  flex: 0 0 auto;
  align-items: center;
  gap: 6px;
  border-bottom: 1px solid var(--border);
  padding: 4px 6px 4px 10px;
}

.docker-detail-logo {
  display: inline-flex;
  width: 20px;
  height: 20px;
  flex: 0 0 20px;
  align-items: center;
  justify-content: center;
  border-radius: 6px;
  background: color-mix(in srgb, #10b981 18%, transparent);
  color: #10b981;
}

.docker-detail-logo :deep(svg) {
  width: 13px;
  height: 13px;
}

.docker-detail-name {
  min-width: 0;
  max-width: 30%;
  overflow: hidden;
  font-size: 12px;
  font-weight: 600;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.docker-badge {
  display: inline-block;
  flex: 0 0 auto;
  padding: 0 6px;
  border-radius: 8px;
  font-size: 11px;
  line-height: 16px;
  background: rgba(128, 128, 128, 0.18);
}

.docker-state-running {
  background: rgba(34, 160, 94, 0.22);
}

.docker-state-paused,
.docker-state-restarting {
  background: rgba(217, 154, 35, 0.25);
}

.docker-state-dead {
  background: rgba(214, 69, 69, 0.25);
}

.docker-detail-tabs {
  display: flex;
  min-width: 0;
  flex: 1 1 auto;
  align-items: center;
  gap: 2px;
  overflow-x: auto;
  scrollbar-width: none;
}

.docker-detail-tab {
  display: inline-flex;
  flex: 0 0 auto;
  align-items: center;
  gap: 5px;
  border: none;
  border-radius: var(--radius-control);
  background: none;
  padding: 4px 8px;
  color: var(--muted-foreground);
  font: inherit;
  font-size: 11px;
  cursor: pointer;
  white-space: nowrap;
}

.docker-detail-tab:hover {
  background: var(--accent);
  color: var(--foreground);
}

.docker-detail-tab.is-active {
  background: color-mix(in srgb, var(--accent) 75%, transparent);
  color: var(--foreground);
  font-weight: 600;
}

.docker-detail-tab:focus-visible {
  outline: 2px solid var(--accent, #3b82f6);
  outline-offset: -2px;
}

.docker-detail-close {
  flex: 0 0 auto;
}

.docker-detail-body {
  display: flex;
  min-width: 0;
  min-height: 0;
  flex: 1 1 auto;
  overflow: hidden;
}

.docker-detail-page {
  display: flex;
  min-width: 0;
  min-height: 0;
  flex: 1 1 auto;
  flex-direction: column;
  overflow: auto;
}

/* 窄详情（分栏拖到 55%+ 时详情约 300px）：页头折成两行、页签去图标，
  四个页签都保持可点；否则会横向裁掉「Terminal / Resource usage」。 */
@container (max-width: 520px) {
  .docker-detail-head {
    flex-wrap: wrap;
    row-gap: 2px;
  }

  .docker-detail-name {
    max-width: none;
    flex: 1 1 auto;
  }

  .docker-detail-close {
    margin-left: auto;
  }

  .docker-detail-tabs {
    order: 3;
    flex: 1 1 100%;
  }

  .docker-detail-tab {
    gap: 4px;
    padding: 4px 6px;
    font-size: 10px;
  }

  .docker-detail-tab :deep(svg) {
    display: none;
  }
}
</style>
