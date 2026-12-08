<script setup lang="ts">
// Docker 资源视图：按当前一级视图渲染镜像/卷/网络表格。
// 数据面在 useDockerResources；删除确认在本组件收口。
import { computed, ref, watch } from "vue";
import DockerResourceList from "./DockerResourceList.vue";
import DockerResourceConfirmDialog, { type DockerResourceRemoval } from "./DockerResourceConfirmDialog.vue";
import DockerImageDialogs, { type DockerImageDialogMode } from "./DockerImageDialogs.vue";
import DockerResourceCreateDialog from "./DockerResourceCreateDialog.vue";
import DockerResourceDetailsDialog from "./DockerResourceDetailsDialog.vue";
import DockerImageUntagDialog from "./DockerImageUntagDialog.vue";
import { useDockerResources } from "../composables/useDockerResources";
import { useDockerResourceDetails } from "../composables/useDockerResourceDetails";
import { useDockerImages } from "../composables/useDockerImages";
import {
  dockerResourceRowKey,
  dockerResourceRowLabel,
  type DockerImageRow,
  type DockerResourceKind,
  type DockerResourceRow,
} from "../lib/dockerResources";
import type { DockerCreatableKind, DockerResourceCreateRequest } from "../lib/dockerResourceCreate";

const props = defineProps<{
  t: (key: string, values?: Record<string, string | number>) => string;
  kind: DockerResourceKind;
  params: () => Record<string, unknown>;
  refreshSignal: () => number;
  cli: string;
}>();

const {
  items,
  filtered,
  available,
  needsSudo,
  loading,
  error,
  actionError,
  query,
  busyKey,
  selectedKey,
  load,
  remove,
  select,
} = useDockerResources({
  kind: () => props.kind,
  params: props.params,
  enabled: () => true,
  refreshSignal: props.refreshSignal,
});

const pending = ref<(DockerResourceRemoval & { row: DockerResourceRow }) | null>(null);
const removalBusy = ref(false);
const imageDialog = ref<{ mode: DockerImageDialogMode; image: string; reference?: string } | null>(null);
const createOpen = ref(false);
const createBusy = ref(false);
const createError = ref("");
const untagTarget = ref<{ reference: string } | null>(null);
const untagBusy = ref(false);
const untagError = ref("");
const creatableKind = computed<DockerCreatableKind>(() =>
  props.kind === "networks" ? "networks" : "volumes",
);

const {
  busy: imageBusy,
  error: imageError,
  layers: imageLayers,
  pull,
  push,
  exportImage,
  tag,
  untag,
  loadHistory,
} = useDockerImages({ params: props.params });

const {
  visible: detailsVisible,
  kind: detailsKind,
  id: detailsId,
  label: detailsLabel,
  payload: detailsPayload,
  loading: detailsLoading,
  error: detailsError,
  openDetails,
  closeDetails,
} = useDockerResourceDetails({ params: props.params });

// 切 kind 时收口未确认的删除，避免确认弹窗把旧资源的 id 套到新资源类型上。
watch(
  () => props.kind,
  () => {
    pending.value = null;
    removalBusy.value = false;
    imageDialog.value = null;
    createOpen.value = false;
    createError.value = "";
    untagTarget.value = null;
    untagError.value = "";
    closeDetails();
  },
);

function requestRemove(row: DockerResourceRow): void {
  pending.value = {
    kind: props.kind,
    id: dockerResourceRowKey(props.kind, row),
    label: dockerResourceRowLabel(props.kind, row),
    row,
  };
}

function requestDetails(row: DockerResourceRow): void {
  void openDetails(
    props.kind,
    dockerResourceRowKey(props.kind, row),
    dockerResourceRowLabel(props.kind, row),
  );
}

async function confirmRemove(accepted: boolean): Promise<void> {
  const target = pending.value;
  if (!accepted || !target) {
    pending.value = null;
    return;
  }
  removalBusy.value = true;
  try {
    await remove(target.row);
  } finally {
    removalBusy.value = false;
    pending.value = null;
  }
}

function openPull(): void {
  imageError.value = "";
  imageDialog.value = { mode: "pull", image: "" };
}

function openTag(row: DockerResourceRow): void {
  imageError.value = "";
  imageDialog.value = { mode: "tag", image: (row as DockerImageRow).id };
}

function openPush(row: DockerResourceRow): void {
  imageError.value = "";
  const source = imageRow(row);
  imageDialog.value = { mode: "push", image: source.id, reference: source.repoTags[0] ?? "" };
}

function openExport(row: DockerResourceRow): void {
  imageError.value = "";
  imageDialog.value = { mode: "save", image: imageRow(row).id };
}

async function submitPush(reference: string): Promise<void> {
  if (!(await push(reference))) return;
  imageDialog.value = null;
  await load();
}

async function submitExport(path: string): Promise<void> {
  const source = imageDialog.value?.image;
  if (!source) return;
  if (!(await exportImage(source, path))) return;
  imageDialog.value = null;
  await load();
}

function openHistory(row: DockerResourceRow): void {
  imageError.value = "";
  const image = (row as DockerImageRow).id;
  imageDialog.value = { mode: "history", image };
  void loadHistory(image);
}

async function submitPull(image: string): Promise<void> {
  if (!(await pull(image))) return;
  imageDialog.value = null;
  await load();
}

async function submitTag(target: string): Promise<void> {
  const image = imageDialog.value?.image;
  if (!image) return;
  if (!(await tag(image, target))) return;
  imageDialog.value = null;
  await load();
}

function imageRow(row: DockerResourceRow): DockerImageRow {
  return row as DockerImageRow;
}

function openCreate(): void {
  createError.value = "";
  createOpen.value = true;
}

async function submitCreate(request: DockerResourceCreateRequest): Promise<void> {
  createBusy.value = true;
  createError.value = "";
  try {
    await window.dbxPlugin.invoke(
      "docker/resources/create",
      { ...props.params(), ...request },
      { timeoutMs: 70_000 },
    );
    createOpen.value = false;
    await load();
  } catch (cause) {
    createError.value = cause instanceof Error ? cause.message : String(cause);
  } finally {
    createBusy.value = false;
  }
}

function requestUntag(_row: DockerResourceRow, reference: string): void {
  untagError.value = "";
  untagTarget.value = { reference };
}

async function confirmUntag(): Promise<void> {
  const target = untagTarget.value;
  if (!target) return;
  untagBusy.value = true;
  untagError.value = "";
  try {
    if (!(await untag(target.reference))) {
      untagError.value = imageError.value;
      return;
    }
    untagTarget.value = null;
    await load();
  } finally {
    untagBusy.value = false;
  }
}
</script>

<template>
  <DockerResourceList
    :t="props.t"
    :kind="props.kind"
    :rows="filtered"
    :total="items.length"
    :query="query"
    :loading="loading"
    :available="available"
    :needs-sudo="needsSudo"
    :error="error"
    :action-error="actionError"
    :busy-key="busyKey"
    :selected-key="selectedKey"
    @update:query="query = $event"
    @refresh="load"
    @select="select"
    @details="requestDetails"
    @remove="requestRemove"
    @pull="openPull"
    @tag="openTag"
    @history="openHistory"
    @untag="requestUntag"
    @create="openCreate"
    @push="openPush"
    @export-image="openExport"
  />
  <DockerResourceDetailsDialog
    :t="props.t"
    :open="detailsVisible"
    :kind="detailsKind"
    :id="detailsId"
    :label="detailsLabel"
    :payload="detailsPayload"
    :loading="detailsLoading"
    :error="detailsError"
    @close="closeDetails"
  />
  <DockerResourceConfirmDialog
    :t="props.t"
    :pending="pending"
    :busy="removalBusy"
    :cli="props.cli"
    @confirm="confirmRemove"
  />
  <DockerImageDialogs
    :t="props.t"
    :mode="imageDialog?.mode ?? null"
    :image="imageDialog?.image ?? ''"
    :reference="imageDialog?.reference ?? ''"
    :busy="imageBusy"
    :error="imageError"
    :layers="imageLayers"
    @close="imageDialog = null"
    @submit-pull="submitPull"
    @submit-tag="submitTag"
    @submit-push="submitPush"
    @submit-export="submitExport"
    @load-history="loadHistory"
  />
  <DockerResourceCreateDialog
    :t="props.t"
    :open="createOpen"
    :kind="creatableKind"
    :busy="createBusy"
    :error="createError"
    @close="createOpen = false"
    @submit="submitCreate"
  />
  <DockerImageUntagDialog
    :t="props.t"
    :open="untagTarget !== null"
    :reference="untagTarget?.reference ?? ''"
    :busy="untagBusy"
    :error="untagError"
    @close="untagTarget = null"
    @confirm="confirmUntag"
  />
</template>
