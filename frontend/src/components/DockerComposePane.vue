<script setup lang="ts">
// Compose 项目清单（只读）：`docker compose ls --all` 的项目名 / 状态 / 配置文件。
// 编排执行（up/down/restart）尚未接入，面板明确说明这一点，避免误以为可操作。
import { ref } from "vue";
import { Loader2, RefreshCw } from "@lucide/vue";
import DockerLoadingBlock from "./DockerLoadingBlock.vue";
import { useDockerCompose } from "../composables/useDockerCompose";
import { dockerComposeStatusLabel } from "../lib/dockerCompose";
import DockerComposeConfirmDialog from "./DockerComposeConfirmDialog.vue";

const props = defineProps<{
  t: (key: string, values?: Record<string, string | number>) => string;
  params: () => Record<string, unknown>;
  refreshSignal: () => number;
}>();

const { payload, loading, error, load, action } = useDockerCompose({
  params: props.params,
  refreshSignal: props.refreshSignal,
});

const ACTIONS = ["up", "stop", "restart", "down"] as const;
type ComposeActionName = (typeof ACTIONS)[number];

const pending = ref<{ project: string; action: ComposeActionName; configFile: string } | null>(null);
const busy = ref(false);
const actionError = ref("");

function requestAction(project: string, name: ComposeActionName, configFile: string): void {
  actionError.value = "";
  pending.value = { project, action: name, configFile };
}

function closeAction(): void {
  pending.value = null;
  busy.value = false;
  actionError.value = "";
}

async function confirmAction(): Promise<void> {
  const target = pending.value;
  if (!target) return;
  busy.value = true;
  actionError.value = "";
  try {
    if (!(await action(target.project, target.action, { configFile: target.configFile }))) {
      actionError.value = error.value;
      return;
    }
    pending.value = null;
  } finally {
    busy.value = false;
  }
}
</script>

<template>
  <div class="docker-compose-pane">
    <div class="docker-compose-toolbar">
      <strong>{{ props.t("docker.composeTitle") }}</strong>
      <span v-if="payload.composeVersion" class="docker-compose-version mono">
        {{ props.t("docker.composeVersion", { version: payload.composeVersion }) }}
      </span>
      <span class="docker-compose-spacer" />
      <button
        type="button"
        class="icon-button"
        :title="props.t('docker.refresh')"
        :aria-label="props.t('docker.refresh')"
        :disabled="loading"
        data-test="docker-compose-refresh"
        @click="load"
      >
        <Loader2 v-if="loading" class="spinning" />
        <RefreshCw v-else />
      </button>
    </div>

    <p v-if="error" class="docker-hint docker-hint-error" :title="error">
      {{ props.t("docker.composeLoadFailed", { error }) }}
    </p>

    <DockerLoadingBlock
      v-if="loading && !payload.projects.length"
      :t="props.t"
      label-key="docker.resourceLoading"
    />

    <div v-else-if="!payload.available" class="docker-empty docker-unavailable">
      <p class="docker-empty-title">{{ props.t("docker.composeUnavailable") }}</p>
      <p v-if="payload.needsSudo" class="docker-empty-hint">{{ props.t("docker.composeNeedsSudo") }}</p>
    </div>

    <div v-else class="docker-compose-scroll" :class="{ 'is-refreshing': loading }" :aria-busy="loading">
      <p class="docker-compose-hint">{{ props.t("docker.composeHint") }}</p>
      <p v-if="!payload.projects.length" class="docker-empty" data-test="docker-compose-empty">
        {{ props.t("docker.composeEmpty") }}
      </p>
      <table v-else class="docker-resource-table" data-test="docker-compose-table">
        <thead>
          <tr>
            <th>{{ props.t("docker.composeName") }}</th>
            <th>{{ props.t("docker.composeStatus") }}</th>
            <th>{{ props.t("docker.composeConfigFiles") }}</th>
            <th class="docker-resource-actions-col">{{ props.t("docker.colActions") }}</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="project in payload.projects" :key="project.name">
            <td class="docker-resource-strong">{{ project.name }}</td>
            <td>
              <span class="docker-compose-badge" :data-state="project.state">
                {{ dockerComposeStatusLabel(project) }}
              </span>
              <span class="docker-compose-state">{{ project.status }}</span>
            </td>
            <td class="mono docker-compose-files">
              <span v-for="file in project.configFiles" :key="file" :title="file">{{ file }}</span>
            </td>
            <td class="docker-resource-actions-col docker-compose-actions">
              <button
                v-for="name in ACTIONS"
                :key="name"
                type="button"
                class="docker-compose-action"
                :data-test="`docker-compose-${name}-${project.name}`"
                :disabled="busy || loading"
                @click="requestAction(project.name, name, project.configFiles[0] ?? '')"
              >
                {{ props.t(`docker.composeAction${name[0].toUpperCase()}${name.slice(1)}`) }}
              </button>
            </td>
          </tr>
        </tbody>
      </table>
    </div>

    <DockerComposeConfirmDialog
      :t="props.t"
      :open="pending !== null"
      :project="pending?.project ?? ''"
      :action="pending?.action ?? ''"
      :config-file="pending?.configFile ?? ''"
      :busy="busy"
      :error="actionError"
      @close="closeAction"
      @confirm="confirmAction"
    />
  </div>
</template>

<style scoped>
.docker-compose-pane {
  display: flex;
  min-width: 0;
  min-height: 0;
  flex: 1 1 auto;
  flex-direction: column;
}

.docker-compose-toolbar {
  display: flex;
  flex: 0 0 auto;
  align-items: center;
  gap: 8px;
  padding: 6px 10px 2px;
  font-size: 12px;
}

.docker-compose-version {
  font-size: 10px;
  opacity: 0.6;
}

.docker-compose-spacer {
  flex: 1 1 auto;
}

.docker-compose-scroll.is-refreshing {
  opacity: 0.72;
  transition: opacity 120ms ease;
}

.docker-compose-scroll {
  min-height: 0;
  flex: 1 1 auto;
  overflow: auto;
  padding: 4px 10px 12px;
}

.docker-compose-hint {
  margin: 2px 0 6px;
  color: var(--muted-foreground);
  font-size: 11px;
  line-height: 1.5;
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
  vertical-align: top;
}

.docker-resource-strong {
  font-weight: 600;
}

.docker-compose-badge {
  border-radius: 999px;
  padding: 1px 7px;
  background: color-mix(in srgb, var(--success, #2f9e44) 18%, transparent);
  font-size: 10px;
  font-weight: 600;
}

.docker-compose-badge[data-state="exited"] {
  background: color-mix(in srgb, var(--danger, #d64545) 16%, transparent);
}

.docker-compose-badge[data-state="paused"] {
  background: color-mix(in srgb, currentColor 12%, transparent);
}

.docker-compose-state {
  margin-left: 6px;
  font-size: 10px;
  opacity: 0.6;
}

.docker-compose-files {
  display: flex;
  flex-direction: column;
  gap: 1px;
  max-width: 46ch;
  overflow: hidden;
}

.docker-compose-files span {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  direction: rtl;
  text-align: left;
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

.docker-compose-actions {
  white-space: nowrap;
}

.docker-compose-action {
  margin-right: 4px;
  border: 1px solid var(--border);
  border-radius: 6px;
  background: transparent;
  padding: 2px 7px;
  color: inherit;
  font: inherit;
  font-size: 10px;
  cursor: pointer;
}

.docker-compose-action:hover:not(:disabled) {
  background: color-mix(in srgb, currentColor 8%, transparent);
}

.docker-compose-action:disabled {
  cursor: not-allowed;
  opacity: 0.5;
}

.spinning {
  animation: docker-compose-spin 1s linear infinite;
}

@keyframes docker-compose-spin {
  to {
    transform: rotate(360deg);
  }
}
</style>
