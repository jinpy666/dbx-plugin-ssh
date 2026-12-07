<script setup lang="ts">
// Docker 各页签统一的加载占位：一个转圈 + 一句文案，避免每个面板各写一份
// 结构（容器列表、资源表、引擎、Compose、清理弹窗共用）。`compact` 用于
// 弹窗/内嵌场景，尺寸略小。
import { Loader2 } from "@lucide/vue";

const props = defineProps<{
  t: (key: string, values?: Record<string, string | number>) => string;
  labelKey: string;
  compact?: boolean;
}>();
</script>

<template>
  <p
    class="docker-loading-block"
    :class="{ 'is-compact': props.compact }"
    role="status"
    aria-live="polite"
    :aria-label="props.t(props.labelKey)"
    data-test="docker-loading-block"
  >
    <Loader2 class="spinning" aria-hidden="true" />
    <span>{{ props.t(props.labelKey) }}</span>
  </p>
</template>

<style scoped>
.docker-loading-block {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 10px 12px;
  font-size: 12px;
  opacity: 0.7;
}

.docker-loading-block.is-compact {
  padding: 6px 8px;
  font-size: 11px;
}

.spinning {
  width: 1em;
  height: 1em;
  animation: docker-loading-spin 1s linear infinite;
}

@keyframes docker-loading-spin {
  to {
    transform: rotate(360deg);
  }
}
</style>
