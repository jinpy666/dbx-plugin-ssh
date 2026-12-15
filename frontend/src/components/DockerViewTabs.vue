<script setup lang="ts">
// Docker 浮窗一级视图切换：容器 / 镜像 / 卷 / 网络 / Compose / 引擎。
// 纯导航，不持有资源状态（各视图自己的数据面按可见性懒加载）。
import { Boxes, Container, Database, FileCode, Info, Network } from "@lucide/vue";
import type { DockerWindowView } from "../lib/dockerResources";

const props = defineProps<{
  t: (key: string, values?: Record<string, string | number>) => string;
  active: DockerWindowView;
}>();

const emit = defineEmits<{ select: [view: DockerWindowView] }>();

const TABS: Array<{ view: DockerWindowView; label: string; icon: unknown }> = [
  { view: "containers", label: "docker.viewContainers", icon: Container },
  { view: "images", label: "docker.viewImages", icon: Boxes },
  { view: "volumes", label: "docker.viewVolumes", icon: Database },
  { view: "networks", label: "docker.viewNetworks", icon: Network },
  { view: "compose", label: "docker.viewCompose", icon: FileCode },
  { view: "engine", label: "docker.viewEngine", icon: Info },
];
</script>

<template>
  <nav class="docker-view-tabs" role="tablist" :aria-label="props.t('docker.viewLabel')">
    <button
      v-for="tab in TABS"
      :key="tab.view"
      type="button"
      role="tab"
      class="docker-view-tab"
      :class="{ 'is-active': props.active === tab.view }"
      :aria-selected="props.active === tab.view"
      :data-test="`docker-view-${tab.view}`"
      @click="emit('select', tab.view)"
    >
      <component :is="tab.icon" aria-hidden="true" />
      <span>{{ props.t(tab.label) }}</span>
    </button>
  </nav>
</template>

<style scoped>
.docker-view-tabs {
  display: flex;
  flex: 0 0 auto;
  align-items: center;
  gap: 2px;
  border-bottom: 1px solid var(--border);
  padding: 3px 8px;
  overflow-x: auto;
}

.docker-view-tab {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  border: none;
  border-radius: var(--radius-control);
  background: transparent;
  padding: 4px 9px;
  color: inherit;
  font: inherit;
  font-size: 11px;
  white-space: nowrap;
  cursor: pointer;
  opacity: 0.66;
}

.docker-view-tab svg {
  width: 13px;
  height: 13px;
}

.docker-view-tab:hover {
  background: color-mix(in srgb, currentColor 8%, transparent);
  opacity: 0.9;
}

.docker-view-tab.is-active {
  background: color-mix(in srgb, #2496ed 16%, transparent);
  opacity: 1;
}

.docker-view-tab.is-active::after {
  display: none;
}
</style>
