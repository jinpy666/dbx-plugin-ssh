<script setup lang="ts">
// 资源类一级视图的分发壳（镜像/卷/网络/Compose/引擎）：DockerWindow 只保留
// 容器分屏，资源侧切换集中在这里，避免浮窗继续膨胀。
import { computed } from "vue";
import DockerResourcesView from "./DockerResourcesView.vue";
import DockerComposePane from "./DockerComposePane.vue";
import DockerEnginePane from "./DockerEnginePane.vue";
import {
  DOCKER_RESOURCE_KINDS,
  type DockerResourceKind,
  type DockerWindowView,
} from "../lib/dockerResources";

const props = defineProps<{
  t: (key: string, values?: Record<string, string | number>) => string;
  view: DockerWindowView;
  params: () => Record<string, unknown>;
  refreshSignal: () => number;
  cli: string;
}>();

const emit = defineEmits<{ pruned: [] }>();

const kind = computed<DockerResourceKind>(() => props.view as DockerResourceKind);
const isResource = computed(() =>
  (DOCKER_RESOURCE_KINDS as readonly string[]).includes(props.view),
);
</script>

<template>
  <DockerResourcesView
    v-if="isResource"
    :t="props.t"
    :kind="kind"
    :params="props.params"
    :refresh-signal="props.refreshSignal"
    :cli="props.cli"
  />
  <DockerComposePane
    v-else-if="props.view === 'compose'"
    :t="props.t"
    :params="props.params"
    :refresh-signal="props.refreshSignal"
  />
  <DockerEnginePane
    v-else
    :t="props.t"
    :params="props.params"
    :enabled="() => true"
    :refresh-signal="props.refreshSignal"
    @pruned="emit('pruned')"
  />
</template>
