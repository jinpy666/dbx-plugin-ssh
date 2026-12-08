<script setup lang="ts">
// 资源详情弹窗：只呈现 sidecar 白名单投影（镜像/卷/网络）与 usedBy 容器。
// 数据加载在 useDockerResourceDetails；本组件只负责 loading/error/empty 与表格。
import { computed } from "vue";
import { X } from "@lucide/vue";
import { Dialog, DialogContent, DialogTitle } from "./ui/dialog";
import DockerLoadingBlock from "./DockerLoadingBlock.vue";
import { dockerShortId, type DockerResourceKind } from "../lib/dockerResources";
import {
  DOCKER_RESOURCE_LABEL_KEYS,
  dockerLabelEntries,
  type DockerResourceDetailsPayload,
} from "../lib/dockerResourceDetails";

const props = defineProps<{
  t: (key: string, values?: Record<string, string | number>) => string;
  open: boolean;
  kind: DockerResourceKind;
  id: string;
  label: string;
  payload: DockerResourceDetailsPayload | null;
  loading: boolean;
  error: string;
}>();

const emit = defineEmits<{ close: [] }>();

const details = computed(() => props.payload?.details ?? null);
const usedBy = computed(() => props.payload?.usedBy ?? []);
const labels = computed(() => dockerLabelEntries(details.value?.labels ?? {}));
const title = computed(() =>
  props.t("docker.resourceDetailsTitle", {
    resource: props.t(DOCKER_RESOURCE_LABEL_KEYS[props.kind]),
  }),
);
</script>

<template>
  <Dialog :open="props.open" @update:open="(open: boolean) => { if (!open) emit('close'); }">
    <DialogContent class="docker-dialog docker-details-dialog" @escape-key-down.prevent>
      <div class="docker-dialog-header">
        <div>
          <DialogTitle>{{ title }}</DialogTitle>
          <p class="docker-details-subtitle">
            <span class="docker-resource-strong">{{ props.label || props.id }}</span>
            <span v-if="props.label && props.id !== props.label" class="mono docker-details-id">
              {{ dockerShortId(props.id) }}
            </span>
          </p>
        </div>
        <button
          type="button"
          class="icon-button"
          :title="props.t('docker.close')"
          :aria-label="props.t('docker.close')"
          data-test="docker-resource-details-close"
          @click="emit('close')"
        >
          <X />
        </button>
      </div>

      <DockerLoadingBlock
        v-if="props.loading"
        :t="props.t"
        compact
        label-key="docker.resourceDetailsLoading"
      />
      <p v-else-if="props.error" class="docker-error" role="alert" data-test="docker-resource-details-error">
        {{ props.t("docker.resourceDetailsFailed", { error: props.error }) }}
      </p>
      <div
        v-else-if="!details"
        class="docker-empty docker-details-empty"
        data-test="docker-resource-details-empty"
      >
        <p class="docker-empty-hint">{{ props.t("docker.resourceDetailsEmpty") }}</p>
      </div>

      <template v-else>
        <dl class="docker-details-summary" data-test="docker-resource-details-summary">
          <template v-if="props.kind === 'images'">
            <dt>{{ props.t("docker.resourceDetailsId") }}</dt>
            <dd class="mono">{{ details.id }}</dd>
            <dt>{{ props.t("docker.resourceDetailsTags") }}</dt>
            <dd>
              <span v-if="!details.repoTags.length" class="docker-details-muted">—</span>
              <span
                v-for="tag in details.repoTags"
                :key="tag"
                class="docker-details-chip mono"
              >{{ tag }}</span>
            </dd>
            <dt>{{ props.t("docker.resourceDetailsDigests") }}</dt>
            <dd>
              <span v-if="!details.repoDigests.length" class="docker-details-muted">—</span>
              <span
                v-for="digest in details.repoDigests"
                :key="digest"
                class="docker-details-digest mono"
              >{{ digest }}</span>
            </dd>
            <dt>{{ props.t("docker.resourceDetailsCreated") }}</dt>
            <dd>{{ details.createdAt || "—" }}</dd>
            <dt>{{ props.t("docker.resourceDetailsSize") }}</dt>
            <dd>{{ details.size || `${details.sizeBytes} B` }}</dd>
            <dt>{{ props.t("docker.resourceDetailsArchitecture") }}</dt>
            <dd>{{ details.architecture || "—" }}</dd>
            <dt>{{ props.t("docker.resourceDetailsOs") }}</dt>
            <dd>{{ details.os || "—" }}</dd>
            <dt>{{ props.t("docker.resourceDetailsAuthor") }}</dt>
            <dd>{{ details.author || "—" }}</dd>
          </template>

          <template v-else-if="props.kind === 'volumes'">
            <dt>{{ props.t("docker.resourceDetailsName") }}</dt>
            <dd class="docker-resource-strong">{{ details.name || "—" }}</dd>
            <dt>{{ props.t("docker.resourceDetailsDriver") }}</dt>
            <dd>{{ details.driver || "—" }}</dd>
            <dt>{{ props.t("docker.resourceDetailsScope") }}</dt>
            <dd>{{ details.scope || "—" }}</dd>
            <dt>{{ props.t("docker.resourceDetailsMountpoint") }}</dt>
            <dd class="mono">{{ details.mountpoint || "—" }}</dd>
            <dt>{{ props.t("docker.resourceDetailsCreated") }}</dt>
            <dd>{{ details.createdAt || "—" }}</dd>
          </template>

          <template v-else>
            <dt>{{ props.t("docker.resourceDetailsName") }}</dt>
            <dd class="docker-resource-strong">{{ details.name || "—" }}</dd>
            <dt>{{ props.t("docker.resourceDetailsId") }}</dt>
            <dd class="mono">{{ details.id }}</dd>
            <dt>{{ props.t("docker.resourceDetailsDriver") }}</dt>
            <dd>{{ details.driver || "—" }}</dd>
            <dt>{{ props.t("docker.resourceDetailsScope") }}</dt>
            <dd>{{ details.scope || "—" }}</dd>
            <dt>{{ props.t("docker.resourceDetailsInternal") }}</dt>
            <dd>{{ details.internal ? "✓" : "—" }}</dd>
            <dt>{{ props.t("docker.resourceDetailsAttachable") }}</dt>
            <dd>{{ details.attachable ? "✓" : "—" }}</dd>
          </template>
        </dl>

        <section v-if="props.kind === 'networks'" class="docker-details-section">
          <h4>{{ props.t("docker.resourceDetailsIpam") }}</h4>
          <p v-if="!details.ipam.length" class="docker-details-muted">—</p>
          <table v-else class="docker-details-table" data-test="docker-resource-details-ipam">
            <thead>
              <tr>
                <th>{{ props.t("docker.resourceDetailsSubnet") }}</th>
                <th>{{ props.t("docker.resourceDetailsGateway") }}</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="row in details.ipam" :key="`${row.subnet}-${row.gateway}`">
                <td class="mono">{{ row.subnet || "—" }}</td>
                <td class="mono">{{ row.gateway || "—" }}</td>
              </tr>
            </tbody>
          </table>
        </section>

        <section class="docker-details-section">
          <h4>{{ props.t("docker.resourceDetailsLabels") }}</h4>
          <p v-if="!labels.length" class="docker-details-muted">
            {{ props.t("docker.resourceDetailsNoLabels") }}
          </p>
          <table v-else class="docker-details-table" data-test="docker-resource-details-labels">
            <tbody>
              <tr v-for="label in labels" :key="label.key">
                <td class="mono docker-details-label-key">{{ label.key }}</td>
                <td class="mono">{{ label.value }}</td>
              </tr>
            </tbody>
          </table>
        </section>

        <section class="docker-details-section" data-test="docker-resource-details-used-by">
          <h4>{{ props.t("docker.resourceDetailsUsedBy") }}</h4>
          <p v-if="!usedBy.length" class="docker-details-muted">
            {{ props.t("docker.resourceDetailsUsedByEmpty") }}
          </p>
          <table v-else class="docker-details-table">
            <thead>
              <tr>
                <th>{{ props.t("docker.resourceDetailsId") }}</th>
                <th>{{ props.t("docker.resourceDetailsContainer") }}</th>
                <th>{{ props.t("docker.resourceDetailsState") }}</th>
              </tr>
            </thead>
            <tbody>
              <tr
                v-for="row in usedBy"
                :key="row.id"
                data-test="docker-resource-details-used-by-row"
              >
                <td class="mono">{{ dockerShortId(row.id) }}</td>
                <td>{{ row.name || "—" }}</td>
                <td>{{ row.state || "—" }}</td>
              </tr>
            </tbody>
          </table>
        </section>
      </template>
    </DialogContent>
  </Dialog>
</template>

<style scoped>
:global(.docker-details-dialog) {
  max-width: 560px;
}

.docker-dialog-header {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 8px;
}

.docker-details-subtitle {
  display: flex;
  align-items: center;
  gap: 6px;
  margin: 4px 0 10px;
  color: var(--muted-foreground);
  font-size: 11px;
  word-break: break-all;
}

.docker-details-id {
  opacity: 0.7;
}

.docker-details-summary {
  display: grid;
  grid-template-columns: minmax(96px, max-content) minmax(0, 1fr);
  gap: 4px 12px;
  margin: 0 0 12px;
  font-size: 11px;
}

.docker-details-summary dt {
  color: var(--muted-foreground);
}

.docker-details-summary dd {
  min-width: 0;
  margin: 0;
  overflow-wrap: anywhere;
}

.docker-details-chip,
.docker-details-digest {
  display: inline-block;
  max-width: 100%;
  margin: 0 4px 3px 0;
  border: 1px solid var(--border);
  border-radius: 5px;
  padding: 1px 5px;
  word-break: break-all;
}

.docker-details-muted {
  margin: 0;
  color: var(--muted-foreground);
  font-size: 11px;
}

.docker-details-section {
  margin-top: 10px;
}

.docker-details-section h4 {
  margin: 0 0 4px;
  font-size: 11px;
  font-weight: 600;
  opacity: 0.85;
}

.docker-details-table {
  width: 100%;
  border-collapse: collapse;
  font-size: 11px;
}

.docker-details-table th,
.docker-details-table td {
  max-width: 260px;
  border-bottom: 1px solid color-mix(in srgb, currentColor 8%, transparent);
  padding: 3px 5px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  text-align: left;
}

.docker-details-table th {
  font-weight: 600;
  opacity: 0.7;
}

.docker-details-label-key {
  width: 40%;
}

.docker-details-empty {
  align-items: flex-start;
  padding: 12px 0;
}

.docker-error {
  margin: 8px 0 0;
  color: var(--danger, #d64545);
  font-size: 11px;
  line-height: 1.45;
  white-space: pre-line;
}
</style>
