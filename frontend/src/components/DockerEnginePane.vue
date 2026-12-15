<script setup lang="ts">
// Docker 引擎概览：版本/主机摘要 + `docker system df` 磁盘占用。
// 只读视图；清理（prune）不在本轮范围内，避免在概览页引入新的执行面。
import { ref } from "vue";
import { Loader2, RefreshCw } from "@lucide/vue";
import DockerLoadingBlock from "./DockerLoadingBlock.vue";
import { useDockerEngine } from "../composables/useDockerEngine";
import { useDockerPrune } from "../composables/useDockerPrune";
import {
  DOCKER_PRUNE_TARGETS,
  dockerPruneTargetLabelKey,
  type DockerPruneTarget,
} from "../lib/dockerPrune";
import DockerPruneDialog from "./DockerPruneDialog.vue";

const props = defineProps<{
  t: (key: string, values?: Record<string, string | number>) => string;
  params: () => Record<string, unknown>;
  enabled: () => boolean;
  refreshSignal: () => number;
}>();

const emit = defineEmits<{ pruned: [] }>();

const { payload, loading, error, load } = useDockerEngine({
  params: props.params,
  enabled: props.enabled,
  refreshSignal: props.refreshSignal,
});

// 清理：预览与执行状态都在 composable；成功执行后通知父层刷新引擎与资源页。
const {
  preview: prunePreview,
  loading: pruneLoading,
  applying: pruneApplying,
  error: pruneError,
  reclaimed: pruneReclaimed,
  load: loadPrunePreview,
  apply: applyPrune,
  reset: resetPrune,
} = useDockerPrune({ params: props.params });

const pruneOpen = ref(false);
const pruneTarget = ref<DockerPruneTarget | null>(null);

function openPrune(target: DockerPruneTarget): void {
  pruneTarget.value = target;
  pruneOpen.value = true;
  resetPrune();
  void loadPrunePreview(target);
}

function closePrune(): void {
  pruneOpen.value = false;
  pruneTarget.value = null;
  resetPrune();
}

async function runPrune(): Promise<void> {
  const applied = await applyPrune();
  if (applied) emit("pruned");
}

const DISK_LABEL_KEYS: Record<string, string> = {
  images: "docker.viewImages",
  containers: "docker.viewContainers",
  volumes: "docker.viewVolumes",
  networks: "docker.viewNetworks",
  buildCache: "docker.engineDiskBuildCache",
};

function diskLabel(kind: string): string {
  return props.t(DISK_LABEL_KEYS[kind] ?? "docker.engineDiskOther");
}
</script>

<template>
  <div class="docker-engine-pane">
    <div class="docker-engine-toolbar">
      <strong>{{ props.t("docker.engineTitle") }}</strong>
      <span class="docker-engine-spacer" />
      <button
        type="button"
        class="icon-button"
        :title="props.t('docker.refresh')"
        :aria-label="props.t('docker.refresh')"
        :disabled="loading"
        @click="load"
      >
        <Loader2 v-if="loading" class="spinning" />
        <RefreshCw v-else />
      </button>
    </div>

    <p v-if="error" class="docker-hint docker-hint-error" :title="error">
      {{ props.t("docker.engineLoadFailed", { error }) }}
    </p>

    <DockerLoadingBlock
      v-if="loading && !payload.summary"
      :t="props.t"
      label-key="docker.resourceLoading"
    />

    <div v-else-if="!payload.available" class="docker-empty docker-unavailable">
      <p class="docker-empty-title">{{ props.t("docker.unavailableTitle") }}</p>
      <p class="docker-empty-hint">
        <template v-if="payload.needsSudo">{{ props.t("docker.unavailableSudo") }}</template>
        <template v-else>{{ props.t("docker.unavailableMissing") }}</template>
      </p>
    </div>

    <div v-else class="docker-engine-scroll" :class="{ 'is-refreshing': loading }" :aria-busy="loading">
      <section v-if="payload.summary" class="docker-engine-cards">
        <div class="docker-engine-card">
          <span>{{ props.t("docker.engineVersion") }}</span>
          <strong class="mono">{{ payload.summary.engineVersion || "—" }}</strong>
        </div>
        <div class="docker-engine-card">
          <span>{{ props.t("docker.engineApiVersion") }}</span>
          <strong class="mono">{{ payload.summary.apiVersion || "—" }}</strong>
        </div>
        <div class="docker-engine-card">
          <span>{{ props.t("docker.engineContainers") }}</span>
          <strong>
            {{ payload.summary.containersRunning }}
            <small>/ {{ payload.summary.containers }}</small>
          </strong>
        </div>
        <div class="docker-engine-card">
          <span>{{ props.t("docker.engineImages") }}</span>
          <strong>{{ payload.summary.images }}</strong>
        </div>
        <div class="docker-engine-card">
          <span>{{ props.t("docker.engineOs") }}</span>
          <strong>{{ payload.summary.operatingSystem || "—" }}</strong>
        </div>
        <div class="docker-engine-card">
          <span>{{ props.t("docker.engineArchitecture") }}</span>
          <strong class="mono">{{ payload.summary.architecture || "—" }}</strong>
        </div>
        <div class="docker-engine-card">
          <span>{{ props.t("docker.engineKernel") }}</span>
          <strong class="mono">{{ payload.summary.kernelVersion || "—" }}</strong>
        </div>
        <div class="docker-engine-card">
          <span>{{ props.t("docker.engineStorage") }}</span>
          <strong class="mono">{{ payload.summary.storageDriver || "—" }}</strong>
        </div>
        <div class="docker-engine-card docker-engine-card-wide">
          <span>{{ props.t("docker.engineRootDir") }}</span>
          <strong class="mono">{{ payload.summary.dockerRootDir || "—" }}</strong>
        </div>
      </section>

      <section v-if="payload.summary?.securityOptions.length || payload.summary?.warnings.length" class="docker-engine-notes">
        <p v-if="payload.summary?.securityOptions.length">
          <strong>{{ props.t("docker.engineSecurity") }}</strong>
          <span>{{ payload.summary.securityOptions.join(" · ") }}</span>
        </p>
        <p v-if="payload.summary?.warnings.length" class="docker-engine-warning">
          <strong>{{ props.t("docker.engineWarnings") }}</strong>
          <span>{{ payload.summary.warnings.join(" · ") }}</span>
        </p>
      </section>

      <section class="docker-engine-disk">
        <h4>{{ props.t("docker.engineDiskUsage") }}</h4>
        <p v-if="!payload.diskUsage.length" class="docker-empty">{{ props.t("docker.engineDiskEmpty") }}</p>
        <table v-else class="docker-resource-table" data-test="docker-engine-disk-table">
          <thead>
            <tr>
              <th>{{ props.t("docker.engineDiskKind") }}</th>
              <th>{{ props.t("docker.engineDiskTotal") }}</th>
              <th>{{ props.t("docker.engineDiskActive") }}</th>
              <th>{{ props.t("docker.engineDiskSize") }}</th>
              <th>{{ props.t("docker.engineDiskReclaimable") }}</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="row in payload.diskUsage" :key="row.kind">
              <td class="docker-resource-strong">{{ diskLabel(row.kind) }}</td>
              <td>{{ row.total }}</td>
              <td>{{ row.active }}</td>
              <td>{{ row.size }}</td>
              <td>
                {{ row.reclaimable }}
                <span v-if="row.reclaimablePercent !== null" class="docker-resource-muted">
                  ({{ row.reclaimablePercent }}%)
                </span>
              </td>
            </tr>
          </tbody>
        </table>
      </section>

      <section class="docker-engine-prune">
        <h4>{{ props.t("docker.pruneTitle") }}</h4>
        <p class="docker-prune-hint">{{ props.t("docker.pruneHint") }}</p>
        <div class="docker-prune-targets">
          <button
            v-for="target in DOCKER_PRUNE_TARGETS"
            :key="target"
            type="button"
            class="docker-prune-target"
            :data-test="`docker-prune-target-${target}`"
            :disabled="pruneLoading || pruneApplying"
            @click="openPrune(target)"
          >
            {{ props.t(dockerPruneTargetLabelKey(target)) }}
          </button>
        </div>
      </section>
    </div>

    <DockerPruneDialog
      :t="props.t"
      :open="pruneOpen"
      :target="pruneTarget"
      :preview="prunePreview"
      :loading="pruneLoading"
      :applying="pruneApplying"
      :error="pruneError"
      :reclaimed="pruneReclaimed"
      @close="closePrune"
      @apply="runPrune"
    />
  </div>
</template>

<style scoped>
.docker-engine-pane {
  display: flex;
  min-width: 0;
  min-height: 0;
  flex: 1 1 auto;
  flex-direction: column;
}

.docker-engine-toolbar {
  display: flex;
  flex: 0 0 auto;
  align-items: center;
  gap: 6px;
  padding: 6px 10px 2px;
  font-size: 12px;
}

.docker-engine-spacer {
  flex: 1 1 auto;
}

.docker-engine-scroll {
  min-height: 0;
  flex: 1 1 auto;
  overflow: auto;
  padding: 6px 10px 12px;
}

.docker-engine-scroll.is-refreshing {
  opacity: 0.72;
  transition: opacity 120ms ease;
}

.docker-engine-cards {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(150px, 1fr));
  gap: 6px;
}

.docker-engine-card {
  display: flex;
  min-width: 0;
  flex-direction: column;
  gap: 2px;
  border: 1px solid var(--border);
  border-radius: var(--radius-lg);
  padding: 6px 8px;
  font-size: 11px;
  opacity: 0.9;
}

.docker-engine-card span {
  font-size: 10px;
  opacity: 0.62;
}

.docker-engine-card strong {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.docker-engine-card small {
  font-weight: 400;
  opacity: 0.6;
}

.docker-engine-card-wide {
  grid-column: 1 / -1;
}

.docker-engine-notes {
  display: flex;
  flex-direction: column;
  gap: 4px;
  margin-top: 8px;
  font-size: 11px;
}

.docker-engine-notes p {
  display: flex;
  gap: 6px;
  margin: 0;
  overflow-wrap: anywhere;
}

.docker-engine-notes strong {
  flex: 0 0 auto;
  opacity: 0.7;
}

.docker-engine-warning {
  color: var(--danger, #d64545);
}

.docker-engine-disk {
  margin-top: 12px;
}

.docker-engine-disk h4 {
  margin: 0 0 4px;
  font-size: 12px;
}

.docker-engine-prune {
  margin-top: 14px;
}

.docker-engine-prune h4 {
  margin: 0 0 4px;
  font-size: 12px;
}

.docker-prune-hint {
  max-width: 72ch;
  margin: 0 0 6px;
  color: var(--muted-foreground);
  font-size: 11px;
  line-height: 1.5;
}

.docker-prune-targets {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}

.docker-prune-target {
  border: 1px solid var(--border);
  border-radius: var(--radius-control);
  background: transparent;
  padding: 5px 10px;
  color: inherit;
  font: inherit;
  font-size: 11px;
  cursor: pointer;
}

.docker-prune-target:hover:not(:disabled) {
  background: color-mix(in srgb, currentColor 6%, transparent);
}

.docker-prune-target:disabled {
  cursor: not-allowed;
  opacity: 0.55;
}

.docker-resource-table {
  width: 100%;
  border-collapse: collapse;
  font-size: 11px;
}

.docker-resource-table th {
  border-bottom: 1px solid var(--border);
  padding: 5px 6px;
  text-align: left;
  font-weight: 600;
  white-space: nowrap;
  opacity: 0.72;
}

.docker-resource-table td {
  border-bottom: 1px solid color-mix(in srgb, currentColor 8%, transparent);
  padding: 5px 6px;
  white-space: nowrap;
}

.docker-resource-strong {
  font-weight: 600;
}

.docker-resource-muted {
  opacity: 0.72;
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
  padding: 14px;
  opacity: 1;
}

.docker-empty-title {
  font-weight: 600;
  opacity: 0.95;
}

.docker-empty-hint {
  max-width: 68ch;
  margin: 0;
  color: var(--muted-foreground);
  line-height: 1.55;
}

.docker-hint {
  padding: 4px 10px 0;
  font-size: 11px;
  opacity: 0.7;
}

.docker-hint-error {
  color: var(--danger, #d64545);
  opacity: 1;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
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
