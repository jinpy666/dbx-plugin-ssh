<script setup lang="ts">
// Docker 资源表格（镜像/卷/网络共用）：搜索、行选中、单行删除。
// 数据加载/删除 RPC 在 useDockerResources；本组件只呈现并上抛事件。
import { computed, ref } from "vue";
import DockerLoadingBlock from "./DockerLoadingBlock.vue";
import { Download, HardDriveDownload, Info, Layers, Loader2, Plus, RefreshCw, Search, Tag, Tags, Trash2, Upload, X } from "@lucide/vue";
import {
  dockerResourceRowKey,
  dockerResourceRowLabel,
  dockerShortId,
  formatDockerResourceSize,
  type DockerImageRow,
  type DockerNetworkRow,
  type DockerResourceKind,
  type DockerResourceRow,
  type DockerVolumeRow,
} from "../lib/dockerResources";

const props = defineProps<{
  t: (key: string, values?: Record<string, string | number>) => string;
  kind: DockerResourceKind;
  rows: readonly DockerResourceRow[];
  total: number;
  query: string;
  loading: boolean;
  available: boolean | null;
  needsSudo: boolean;
  error: string;
  actionError: string;
  busyKey: string;
  selectedKey: string;
}>();

const emit = defineEmits<{
  "update:query": [value: string];
  refresh: [];
  select: [row: DockerResourceRow];
  details: [row: DockerResourceRow];
  remove: [row: DockerResourceRow];
  pull: [];
  tag: [row: DockerResourceRow];
  history: [row: DockerResourceRow];
  untag: [row: DockerResourceRow, reference: string];
  create: [];
  push: [row: DockerResourceRow];
  exportImage: [row: DockerResourceRow];
}>();

const searchActive = computed(() => props.query.trim().length > 0);

function image(row: DockerResourceRow): DockerImageRow {
  return row as DockerImageRow;
}

function volume(row: DockerResourceRow): DockerVolumeRow {
  return row as DockerVolumeRow;
}

function network(row: DockerResourceRow): DockerNetworkRow {
  return row as DockerNetworkRow;
}

function rowKey(row: DockerResourceRow): string {
  return dockerResourceRowKey(props.kind, row);
}

function rowLabel(row: DockerResourceRow): string {
  return dockerResourceRowLabel(props.kind, row);
}

function rowBusy(row: DockerResourceRow): boolean {
  return props.busyKey === rowKey(row);
}

function selectRow(row: DockerResourceRow): void {
  emit("select", row);
}

// 按标签删除的下拉：一次只展开一行，点条目后立即收起。
const tagMenuKey = ref("");

function toggleTagMenu(row: DockerResourceRow): void {
  const key = rowKey(row);
  tagMenuKey.value = tagMenuKey.value === key ? "" : key;
}

function emitUntag(row: DockerResourceRow, reference: string): void {
  tagMenuKey.value = "";
  emit("untag", row, reference);
}

function removeRow(row: DockerResourceRow): void {
  emit("remove", row);
}
</script>

<template>
  <div class="docker-resource-pane">
    <div class="docker-resource-toolbar">
      <label class="docker-search-wrap">
        <Search class="docker-search-icon" aria-hidden="true" />
        <input
          :value="props.query"
          class="docker-search"
          type="search"
          :placeholder="props.t('docker.resourceSearchPlaceholder')"
          :aria-label="props.t('docker.resourceSearchPlaceholder')"
          data-test="docker-resource-search"
          @input="emit('update:query', ($event.target as HTMLInputElement).value)"
        />
        <button
          v-if="searchActive"
          type="button"
          class="docker-search-clear"
          :title="props.t('docker.resourceSearchClear')"
          :aria-label="props.t('docker.resourceSearchClear')"
          @click="emit('update:query', '')"
        ><X /></button>
      </label>
      <button
        v-if="props.kind === 'images'"
        type="button"
        class="icon-button"
        :title="props.t('docker.imagePull')"
        :aria-label="props.t('docker.imagePull')"
        data-test="docker-image-pull-open"
        @click="emit('pull')"
      >
        <Download />
      </button>
      <button
        v-if="props.kind !== 'images'"
        type="button"
        class="icon-button"
        :title="props.t('docker.resourceCreateAction')"
        :aria-label="props.t('docker.resourceCreateAction')"
        data-test="docker-resource-create-open"
        @click="emit('create')"
      >
        <Plus />
      </button>
      <button
        type="button"
        class="icon-button"
        :title="props.t('docker.refresh')"
        :aria-label="props.t('docker.refresh')"
        :disabled="props.loading"
        @click="emit('refresh')"
      >
        <Loader2 v-if="props.loading" class="spinning" />
        <RefreshCw v-else />
      </button>
      <span v-if="searchActive" class="docker-match-count" data-test="docker-resource-count">
        {{ props.rows.length }}/{{ props.total }}
      </span>
    </div>

    <p v-if="props.error" class="docker-hint docker-hint-error" :title="props.error">
      {{ props.t("docker.resourceLoadFailed", { error: props.error }) }}
    </p>
    <p v-if="props.actionError" class="docker-hint docker-hint-error" :title="props.actionError">
      {{ props.t("docker.resourceRemoveFailed", { error: props.actionError }) }}
    </p>

    <DockerLoadingBlock
      v-if="props.loading && props.available === null"
      :t="props.t"
      label-key="docker.resourceLoading"
    />

    <div v-else-if="props.available === false" class="docker-empty docker-unavailable">
      <p class="docker-empty-title">{{ props.t("docker.unavailableTitle") }}</p>
      <p class="docker-empty-hint">
        <template v-if="props.needsSudo">{{ props.t("docker.unavailableSudo") }}</template>
        <template v-else>{{ props.t("docker.unavailableMissing") }}</template>
      </p>
    </div>

    <div v-else-if="!props.rows.length" class="docker-empty docker-resource-empty" data-test="docker-resource-empty">
      <p class="docker-empty-title">
        {{ searchActive ? props.t("docker.resourceNoMatch") : props.t(`docker.${props.kind}EmptyTitle`) }}
      </p>
      <p class="docker-empty-hint">
        {{ searchActive ? props.t("docker.resourceNoMatchHint") : props.t(`docker.${props.kind}EmptyHint`) }}
      </p>
    </div>

    <div
      v-else
      class="docker-resource-table-wrap"
      :class="{ 'is-refreshing': props.loading }"
      :aria-busy="props.loading"
    >
      <table v-if="props.kind === 'images'" class="docker-resource-table" data-test="docker-images-table">
        <thead>
          <tr>
            <th>{{ props.t("docker.imageRepoTag") }}</th>
            <th>{{ props.t("docker.imageId") }}</th>
            <th>{{ props.t("docker.imageSize") }}</th>
            <th>{{ props.t("docker.imageCreated") }}</th>
            <th class="docker-resource-actions-col">{{ props.t("docker.colActions") }}</th>
          </tr>
        </thead>
        <tbody>
          <tr
            v-for="row in props.rows"
            :key="rowKey(row)"
            :class="{ 'is-selected': props.selectedKey === rowKey(row) }"
            :aria-selected="props.selectedKey === rowKey(row)"
            tabindex="0"
            @click="selectRow(row)"
            @keydown.enter.prevent="selectRow(row)"
          >
            <td class="docker-resource-strong" :title="rowLabel(row)">
              {{ rowLabel(row) }}
            </td>
            <td class="mono" :title="image(row).id">{{ dockerShortId(image(row).id) }}</td>
            <td>{{ formatDockerResourceSize(row) }}</td>
            <td class="docker-resource-muted">{{ image(row).createdAt }}</td>
            <td class="docker-resource-actions-col">
              <button type="button" class="icon-button" :title="props.t('docker.actionDetails')" :aria-label="props.t('docker.actionDetails')" data-test="docker-resource-details" @click.stop="emit('details', row)"><Info /></button>
              <div class="docker-tag-menu-wrap">
                <button type="button" class="icon-button" :title="props.t('docker.actionUntag')" :aria-label="props.t('docker.actionUntag')" data-test="docker-image-untag-open" @click.stop="toggleTagMenu(row)"><Tags /></button>
                <div v-if="tagMenuKey === rowKey(row)" class="docker-tag-menu" @click.stop>
                  <p class="docker-tag-menu-title">{{ props.t("docker.imageUntagHint") }}</p>
                  <button v-for="reference in image(row).repoTags" :key="reference" type="button" class="docker-tag-menu-item mono" :data-test="`docker-image-untag-${reference}`" :disabled="rowBusy(row)" @click="emitUntag(row, reference)">{{ reference }}</button>
                </div>
              </div>
              <button type="button" class="icon-button" :title="props.t('docker.imageTag')" :aria-label="props.t('docker.imageTag')" data-test="docker-image-tag" @click.stop="emit('tag', row)"><Tag /></button>
              <button type="button" class="icon-button" :title="props.t('docker.imageHistory')" :aria-label="props.t('docker.imageHistory')" data-test="docker-image-history" @click.stop="emit('history', row)"><Layers /></button>
              <button type="button" class="icon-button" :title="props.t('docker.imagePushNeedsTag')" :aria-label="props.t('docker.imagePush')" data-test="docker-image-push" :disabled="!image(row).repoTags.length || rowBusy(row)" @click.stop="emit('push', row)"><Upload /></button>
              <button type="button" class="icon-button" :title="props.t('docker.imageExport')" :aria-label="props.t('docker.imageExport')" data-test="docker-image-export" :disabled="rowBusy(row)" @click.stop="emit('exportImage', row)"><HardDriveDownload /></button>
              <button type="button" class="icon-button docker-resource-remove" :title="props.t('docker.actionRemove')" :aria-label="props.t('docker.actionRemove')" :disabled="rowBusy(row)" @click.stop="removeRow(row)">
                <Loader2 v-if="rowBusy(row)" class="spinning" />
                <Trash2 v-else />
              </button>
            </td>
          </tr>
        </tbody>
      </table>

      <table v-else-if="props.kind === 'volumes'" class="docker-resource-table" data-test="docker-volumes-table">
        <thead>
          <tr>
            <th>{{ props.t("docker.volumeName") }}</th>
            <th>{{ props.t("docker.volumeDriver") }}</th>
            <th>{{ props.t("docker.volumeScope") }}</th>
            <th>{{ props.t("docker.volumeMountpoint") }}</th>
            <th class="docker-resource-actions-col">{{ props.t("docker.colActions") }}</th>
          </tr>
        </thead>
        <tbody>
          <tr
            v-for="row in props.rows"
            :key="rowKey(row)"
            :class="{ 'is-selected': props.selectedKey === rowKey(row) }"
            :aria-selected="props.selectedKey === rowKey(row)"
            tabindex="0"
            @click="selectRow(row)"
            @keydown.enter.prevent="selectRow(row)"
          >
            <td class="docker-resource-strong" :title="rowLabel(row)">{{ rowLabel(row) }}</td>
            <td>{{ volume(row).driver }}</td>
            <td>{{ volume(row).scope }}</td>
            <td class="mono docker-resource-muted" :title="volume(row).mountpoint">
              {{ volume(row).mountpoint || "—" }}
            </td>
            <td class="docker-resource-actions-col">
              <button
                type="button"
                class="icon-button"
                :title="props.t('docker.actionDetails')"
                :aria-label="props.t('docker.actionDetails')"
                data-test="docker-resource-details"
                @click.stop="emit('details', row)"
              >
                <Info />
              </button>
              <button
                type="button"
                class="icon-button docker-resource-remove"
                :title="props.t('docker.actionRemove')"
                :aria-label="props.t('docker.actionRemove')"
                :disabled="rowBusy(row)"
                @click.stop="removeRow(row)"
              >
                <Loader2 v-if="rowBusy(row)" class="spinning" />
                <Trash2 v-else />
              </button>
            </td>
          </tr>
        </tbody>
      </table>

      <table v-else class="docker-resource-table" data-test="docker-networks-table">
        <thead>
          <tr>
            <th>{{ props.t("docker.networkName") }}</th>
            <th>{{ props.t("docker.networkId") }}</th>
            <th>{{ props.t("docker.networkDriver") }}</th>
            <th>{{ props.t("docker.networkScope") }}</th>
            <th>{{ props.t("docker.networkInternal") }}</th>
            <th class="docker-resource-actions-col">{{ props.t("docker.colActions") }}</th>
          </tr>
        </thead>
        <tbody>
          <tr
            v-for="row in props.rows"
            :key="rowKey(row)"
            :class="{ 'is-selected': props.selectedKey === rowKey(row) }"
            :aria-selected="props.selectedKey === rowKey(row)"
            tabindex="0"
            @click="selectRow(row)"
            @keydown.enter.prevent="selectRow(row)"
          >
            <td class="docker-resource-strong" :title="rowLabel(row)">{{ rowLabel(row) }}</td>
            <td class="mono" :title="network(row).id">{{ dockerShortId(network(row).id) }}</td>
            <td>{{ network(row).driver }}</td>
            <td>{{ network(row).scope }}</td>
            <td>{{ network(row).internal ? "✓" : "—" }}</td>
            <td class="docker-resource-actions-col">
              <button
                type="button"
                class="icon-button"
                :title="props.t('docker.actionDetails')"
                :aria-label="props.t('docker.actionDetails')"
                data-test="docker-resource-details"
                @click.stop="emit('details', row)"
              >
                <Info />
              </button>
              <button
                type="button"
                class="icon-button docker-resource-remove"
                :title="props.t('docker.actionRemove')"
                :aria-label="props.t('docker.actionRemove')"
                :disabled="rowBusy(row)"
                @click.stop="removeRow(row)"
              >
                <Loader2 v-if="rowBusy(row)" class="spinning" />
                <Trash2 v-else />
              </button>
            </td>
          </tr>
        </tbody>
      </table>
    </div>
  </div>
</template>

<style scoped>
.docker-resource-pane {
  display: flex;
  min-width: 0;
  min-height: 0;
  flex: 1 1 auto;
  flex-direction: column;
  overflow: auto;
}

.docker-resource-toolbar {
  display: flex;
  flex: 0 0 auto;
  align-items: center;
  gap: 6px;
  padding: 6px 8px 2px;
}

.docker-search-wrap {
  position: relative;
  display: flex;
  min-width: 0;
  flex: 1 1 auto;
  align-items: center;
}

.docker-search-icon {
  position: absolute;
  left: 7px;
  width: 13px;
  height: 13px;
  opacity: 0.5;
  pointer-events: none;
}

.docker-search {
  width: 100%;
  min-width: 0;
  border: 1px solid var(--border);
  border-radius: var(--radius-control);
  background: transparent;
  padding: 4px 26px 4px 25px;
  color: inherit;
  font: inherit;
  font-size: 11px;
}

.docker-search-clear {
  position: absolute;
  right: 4px;
  display: inline-flex;
  border: none;
  background: none;
  padding: 2px;
  color: inherit;
  cursor: pointer;
  opacity: 0.6;
}

.docker-search-clear svg {
  width: 12px;
  height: 12px;
}

.docker-resource-table-wrap {
  min-height: 0;
  flex: 1 1 auto;
  overflow: auto;
  padding: 2px 6px 8px;
}

.docker-resource-table {
  width: 100%;
  border-collapse: collapse;
  font-size: 11px;
}

.docker-resource-table th {
  position: sticky;
  top: 0;
  z-index: 1;
  background: var(--popover);
  border-bottom: 1px solid var(--border);
  padding: 5px 6px;
  text-align: left;
  font-weight: 600;
  white-space: nowrap;
  opacity: 0.72;
}

.docker-resource-table td {
  max-width: 260px;
  border-bottom: 1px solid color-mix(in srgb, currentColor 8%, transparent);
  padding: 5px 6px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.docker-resource-table tbody tr {
  cursor: pointer;
}

.docker-resource-table tbody tr:hover {
  background: color-mix(in srgb, currentColor 5%, transparent);
}

.docker-resource-table tbody tr.is-selected {
  background: color-mix(in srgb, #2496ed 12%, transparent);
}

.docker-resource-strong {
  font-weight: 600;
}

.docker-resource-muted {
  opacity: 0.72;
}

.docker-resource-actions-col {
  width: 78px;
  text-align: right;
}

.docker-resource-remove {
  opacity: 0.62;
}

.docker-resource-remove:hover:not(:disabled) {
  color: var(--danger, #d64545);
  opacity: 1;
}

.docker-resource-empty {
  align-items: flex-start;
  flex-direction: column;
  gap: 4px;
  padding: 14px;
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

.docker-match-count {
  flex: 0 0 auto;
  font-size: 10px;
  opacity: 0.6;
}

.spinning {
  animation: docker-spin 1s linear infinite;
}

@keyframes docker-spin {
  to {
    transform: rotate(360deg);
  }
}
.docker-resource-table-wrap.is-refreshing {
  opacity: 0.72;
  transition: opacity 120ms ease;
}

.docker-tag-menu-wrap {
  position: relative;
  display: inline-flex;
}

.docker-tag-menu {
  position: absolute;
  z-index: 30;
  top: calc(100% + 4px);
  right: 0;
  min-width: 160px;
  max-height: 220px;
  overflow: auto;
  border: 1px solid var(--border);
  border-radius: var(--radius-lg);
  background: var(--background, #fff);
  padding: 4px;
  box-shadow: 0 8px 20px color-mix(in srgb, currentColor 12%, transparent);
}

.docker-tag-menu-title {
  margin: 2px 4px 4px;
  font-size: 10px;
  opacity: 0.6;
}

.docker-tag-menu-item {
  display: block;
  width: 100%;
  border: 0;
  border-radius: 5px;
  background: transparent;
  padding: 4px 6px;
  color: inherit;
  font: inherit;
  font-size: 11px;
  text-align: left;
  cursor: pointer;
}

.docker-tag-menu-item:hover:not(:disabled) {
  background: color-mix(in srgb, currentColor 8%, transparent);
}

.docker-tag-menu-item:disabled {
  cursor: not-allowed;
  opacity: 0.55;
}

</style>
