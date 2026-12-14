<script setup lang="ts">
// 面板内跨主机互传对话框（DESIGN_MONITOR_PANEL §13.5）。
//
// 两栏远端浏览：左源（文件或目录）、右目标目录。浏览统一走 `sftp/list` 的
// `connectionId` 入参，不要求 SFTP 工作台已打开；提交只 emit 计划，RPC 由
// 面板的 useMonitorTransfer 负责。
import { computed, onMounted, ref, watch } from "vue";
import { Folder, Loader2, X } from "@lucide/vue";
import type { MonitorConnectionRow } from "../lib/monitorProtocol";
import { formatRelayBytes, relayPlanError, type RelayStartInput } from "../lib/hostTransfer";
import { fetchAllSftpListEntries, type SftpListPageResponse } from "../lib/sftpListPages";

/** 大文件二次确认阈值（DESIGN_MONITOR_PANEL §13.4）。 */
const LARGE_SOURCE_BYTES = 1024 ** 3;

interface RemoteEntry {
  name: string;
  uri?: string;
  kind: string;
  size?: number;
}

const props = defineProps<{
  hosts: MonitorConnectionRow[];
  initialSourceId?: string;
  api: { invoke(method: string, params?: unknown): Promise<unknown> };
  busy: boolean;
  t: (key: string, values?: Record<string, string | number>) => string;
  error?: string;
}>();

const emit = defineEmits<{
  (event: "submit", input: RelayStartInput): void;
  (event: "close"): void;
}>();

function connected(row: MonitorConnectionRow): boolean {
  return row.connected === true || row.isConnected === true;
}

const connectedHosts = computed(() => props.hosts.filter(connected));
const sourceId = ref(props.initialSourceId && connectedHosts.value.some((row) => row.id === props.initialSourceId)
  ? props.initialSourceId
  : connectedHosts.value[0]?.id ?? "");
const targetId = ref(connectedHosts.value.find((row) => row.id !== sourceId.value)?.id ?? "");

const sourceDir = ref("/");
const sourcePath = ref("");
const targetDir = ref("/");
const sourceEntries = ref<RemoteEntry[]>([]);
const targetEntries = ref<RemoteEntry[]>([]);
const sourceLoading = ref(false);
const targetLoading = ref(false);
const localError = ref("");
const overwrite = ref(false);
const confirmLarge = ref(false);
const confirmDirectory = ref(false);

// 二次确认只对“当前选中的源/目标”有效：路径或主机一变就重新武装，
// 否则先为目录 A 点过一次的确认会直接放行随后选中的目录 B。
watch([sourceId, targetId, sourcePath, targetDir], () => {
  confirmLarge.value = false;
  confirmDirectory.value = false;
});

/** 当前选中的源文件条目；手动路径或目录本身没有大小。 */
const selectedEntry = computed(() =>
  sourceEntries.value.find((entry) => joinPath(sourceDir.value, entry.name) === sourcePath.value) ?? null,
);
const selectedSize = computed(() =>
  selectedEntry.value?.kind === "file" && typeof selectedEntry.value.size === "number" && selectedEntry.value.size > 0
    ? selectedEntry.value.size
    : null,
);
const sourceIsDirectory = computed(() => selectedEntry.value?.kind === "directory" || sourcePath.value === sourceDir.value);
const largeSource = computed(() => selectedSize.value !== null && selectedSize.value >= LARGE_SOURCE_BYTES);

watch([sourceId, sourcePath], () => {
  confirmLarge.value = false;
  confirmDirectory.value = false;
});

const targetHosts = computed(() => connectedHosts.value.filter((row) => row.id !== sourceId.value));
const planError = computed(() =>
  relayPlanError({
    sourceConnectionId: sourceId.value,
    sourcePath: sourcePath.value,
    targetConnectionId: targetId.value,
    targetDir: targetDir.value,
    overwrite: overwrite.value,
  }),
);
const canSubmit = computed(() => !props.busy && !planError.value && !targetLoading.value && !sourceLoading.value);

function parentPath(path: string): string {
  const trimmed = path.replace(/\/+$/, "");
  const index = trimmed.lastIndexOf("/");
  return index <= 0 ? "/" : trimmed.slice(0, index);
}

function joinPath(dir: string, name: string): string {
  return dir === "/" ? `/${name}` : `${dir}/${name}`;
}

async function list(connectionId: string, path: string): Promise<RemoteEntry[]> {
  const { entries } = await fetchAllSftpListEntries<RemoteEntry>(async (cursor) =>
    (await props.api.invoke(
      "sftp/list",
      cursor ? { connectionId, path, listingId: cursor.listingId, offset: cursor.offset } : { connectionId, path },
    )) as SftpListPageResponse<RemoteEntry> | null,
  );
  return entries;
}

async function loadHome(connectionId: string): Promise<string> {
  const result = (await props.api.invoke("sftp/home", { connectionId })) as { path?: string } | null;
  return result?.path ?? "/";
}

// 两栏各自的列表请求序号：多页续取的 await 拉长了竞态窗口，快速切目录/换主机时
// 迟到的旧列表不得覆盖新视图，也不得清掉新请求的 loading 或报出过时错误。
let sourceListSeq = 0;
let targetListSeq = 0;

async function loadSource(path: string): Promise<void> {
  const source = sourceId.value;
  if (!source) return;
  const seq = ++sourceListSeq;
  sourceLoading.value = true;
  try {
    sourceDir.value = path;
    sourcePath.value = path;
    const entries = await list(source, path);
    if (seq !== sourceListSeq) return;
    sourceEntries.value = entries;
  } catch (error) {
    if (seq !== sourceListSeq) return;
    localError.value = String((error as Error)?.message ?? error);
  } finally {
    if (seq === sourceListSeq) sourceLoading.value = false;
  }
}

/**
 * 手动输入路径：目录则浏览；文件/不可列则保留为选中文件并退回父目录列表，
 * 不把 “not a directory” 当成用户错误弹出来。
 */
async function onSourcePathChange(): Promise<void> {
  const source = sourceId.value;
  if (!source) return;
  const path = sourcePath.value.trim();
  if (!path.startsWith("/")) return;
  const seq = ++sourceListSeq;
  sourceLoading.value = true;
  localError.value = "";
  try {
    sourceDir.value = path;
    const entries = await list(source, path);
    if (seq !== sourceListSeq) return;
    sourceEntries.value = entries;
  } catch {
    if (seq !== sourceListSeq) return;
    const parent = parentPath(path);
    sourceDir.value = parent;
    sourcePath.value = path;
    try {
      const entries = await list(source, parent);
      if (seq !== sourceListSeq) return;
      sourceEntries.value = entries;
    } catch (error) {
      if (seq !== sourceListSeq) return;
      sourceEntries.value = [];
      localError.value = String((error as Error)?.message ?? error);
    }
  } finally {
    if (seq === sourceListSeq) sourceLoading.value = false;
  }
}

async function loadTarget(path: string): Promise<void> {
  const target = targetId.value;
  if (!target) return;
  const seq = ++targetListSeq;
  targetLoading.value = true;
  try {
    targetDir.value = path;
    const entries = await list(target, path);
    if (seq !== targetListSeq) return;
    targetEntries.value = entries;
  } catch (error) {
    if (seq !== targetListSeq) return;
    localError.value = String((error as Error)?.message ?? error);
  } finally {
    if (seq === targetListSeq) targetLoading.value = false;
  }
}

async function onSourceHostChange(): Promise<void> {
  localError.value = "";
  const source = sourceId.value;
  if (targetId.value === source || !targetId.value) {
    targetId.value = targetHosts.value[0]?.id ?? "";
  }
  const home = await loadHome(source);
  // 取 home 期间主机又切走了：本次作废，交给后一次切换收尾。
  if (source !== sourceId.value) return;
  await loadSource(home);
  // 目标可能因源切换而改选（原本是同一台），始终按当前目标重载。
  const target = targetId.value;
  if (target) {
    const targetHome = await loadHome(target);
    if (target === targetId.value) await loadTarget(targetHome);
  }
}

async function onTargetHostChange(): Promise<void> {
  localError.value = "";
  const target = targetId.value;
  const home = await loadHome(target);
  if (target === targetId.value) await loadTarget(home);
}

function onSourceEntry(entry: RemoteEntry): void {
  const next = joinPath(sourceDir.value, entry.name);
  if (entry.kind === "directory") {
    void loadSource(next);
  } else if (entry.kind === "file") {
    sourcePath.value = next;
  }
}

function onTargetEntry(entry: RemoteEntry): void {
  const next = joinPath(targetDir.value, entry.name);
  if (entry.kind === "directory") void loadTarget(next);
}

function submit(): void {
  if (planError.value) {
    localError.value = props.t(planError.value);
    return;
  }
  if (largeSource.value && !confirmLarge.value) {
    confirmLarge.value = true;
    return;
  }
  // 目录大小在扫描前未知，整目录发送要显式二次点击（避免误发整个 home）。
  if (sourceIsDirectory.value && !confirmDirectory.value) {
    confirmDirectory.value = true;
    return;
  }
  emit("submit", {
    sourceConnectionId: sourceId.value,
    sourcePath: sourcePath.value,
    targetConnectionId: targetId.value,
    targetDir: targetDir.value,
    overwrite: overwrite.value,
  });
}

onMounted(async () => {
  if (!sourceId.value) return;
  try {
    const sourceHome = await loadHome(sourceId.value);
    await loadSource(sourceHome);
    if (targetId.value) await loadTarget(await loadHome(targetId.value));
  } catch (error) {
    localError.value = String((error as Error)?.message ?? error);
  }
});
</script>

<template>
  <div class="monitor-dialog-backdrop" data-testid="monitor-transfer-dialog">
    <section class="monitor-dialog">
      <header class="monitor-dialog-head">
        <strong>{{ t("monitor.transferTitle") }}</strong>
        <button type="button" class="monitor-icon-btn" :aria-label="t('monitor.close')" data-testid="monitor-transfer-close" @click="emit('close')">
          <X :size="14" aria-hidden="true" />
        </button>
      </header>

      <div class="monitor-transfer-columns">
        <div class="monitor-transfer-column">
          <label class="monitor-transfer-field">
            <span>{{ t("monitor.transferSource") }}</span>
            <select v-model="sourceId" data-testid="monitor-transfer-source-host" @change="onSourceHostChange">
              <option v-for="host in connectedHosts" :key="host.id" :value="host.id">{{ host.name }}</option>
            </select>
          </label>
          <label class="monitor-transfer-field">
            <span>{{ t("monitor.transferSourcePath") }}</span>
            <input v-model="sourcePath" type="text" spellcheck="false" data-testid="monitor-transfer-source-path" @change="onSourcePathChange" />
          </label>
          <p class="monitor-transfer-hint">{{ t("monitor.transferSourceHint") }}</p>
          <ul class="monitor-transfer-list" data-testid="monitor-transfer-source-list">
            <li v-if="sourceDir !== '/'">
              <button type="button" @click="loadSource(parentPath(sourceDir))">..</button>
            </li>
            <li v-for="entry in sourceEntries" :key="entry.name">
              <button type="button" :class="{ 'is-selected': sourcePath === joinPath(sourceDir, entry.name) }" @click="onSourceEntry(entry)">
                <Folder v-if="entry.kind === 'directory'" :size="12" aria-hidden="true" />
                <span>{{ entry.name }}</span>
              </button>
            </li>
          </ul>
          <p v-if="sourceLoading" class="monitor-transfer-hint">{{ t("monitor.transferLoading") }}</p>
        </div>

        <div class="monitor-transfer-column">
          <label class="monitor-transfer-field">
            <span>{{ t("monitor.transferTarget") }}</span>
            <select v-model="targetId" data-testid="monitor-transfer-target-host" @change="onTargetHostChange">
              <option v-for="host in targetHosts" :key="host.id" :value="host.id">{{ host.name }}</option>
            </select>
          </label>
          <label class="monitor-transfer-field">
            <span>{{ t("monitor.transferTargetDir") }}</span>
            <input v-model="targetDir" type="text" spellcheck="false" data-testid="monitor-transfer-target-dir" @change="loadTarget(targetDir)" />
          </label>
          <p class="monitor-transfer-hint">{{ t("monitor.transferTargetHint") }}</p>
          <ul class="monitor-transfer-list" data-testid="monitor-transfer-target-list">
            <li v-if="targetDir !== '/'">
              <button type="button" @click="loadTarget(parentPath(targetDir))">..</button>
            </li>
            <li v-for="entry in targetEntries" :key="entry.name">
              <button type="button" @click="onTargetEntry(entry)">
                <Folder v-if="entry.kind === 'directory'" :size="12" aria-hidden="true" />
                <span>{{ entry.name }}</span>
              </button>
            </li>
          </ul>
          <p v-if="targetLoading" class="monitor-transfer-hint">{{ t("monitor.transferLoading") }}</p>
        </div>
      </div>

      <label class="monitor-transfer-overwrite">
        <input v-model="overwrite" type="checkbox" data-testid="monitor-transfer-overwrite" />
        <span>{{ t("monitor.transferOverwrite") }}</span>
      </label>

      <p v-if="selectedSize !== null" class="monitor-transfer-hint" data-testid="monitor-transfer-size">
        {{ t("monitor.transferSize", { size: formatRelayBytes(selectedSize) }) }}
      </p>
      <p v-else-if="sourceIsDirectory" class="monitor-transfer-hint" data-testid="monitor-transfer-dir-size">
        {{ t("monitor.transferDirSizeHint") }}
      </p>
      <p v-if="confirmLarge" class="monitor-transfer-error" data-testid="monitor-transfer-large-confirm">
        {{ t("monitor.transferLargeConfirm", { size: formatRelayBytes(selectedSize ?? 0) }) }}
      </p>
      <p v-if="confirmDirectory" class="monitor-transfer-error" data-testid="monitor-transfer-dir-confirm">
        {{ t("monitor.transferDirConfirm", { path: sourcePath }) }}
      </p>

      <p v-if="localError || error" class="monitor-transfer-error" data-testid="monitor-transfer-error">
        {{ localError || error }}
      </p>

      <footer class="monitor-dialog-actions">
        <button type="button" @click="emit('close')">{{ t("cancel") }}</button>
        <button type="button" class="monitor-dialog-primary" :disabled="!canSubmit" data-testid="monitor-transfer-submit" @click="submit">
          <Loader2 v-if="busy" :size="14" class="monitor-spin" aria-hidden="true" />
          {{ t(confirmLarge || confirmDirectory ? "monitor.transferSubmitConfirm" : "monitor.transferSubmit") }}
        </button>
      </footer>
    </section>
  </div>
</template>
