<script setup lang="ts">
// Docker 独立浮窗：容器列表 + 详情分屏，一级页签另有镜像/卷/网络/Compose/引擎。
import { computed, onScopeDispose, ref, watch } from "vue";
import { Loader2 } from "@lucide/vue";
import DockerContainerList, { type DockerContainerRow } from "./DockerContainerList.vue";
import DockerWindowHeader from "./DockerWindowHeader.vue";
import DockerActionConfirmDialog from "./DockerActionConfirmDialog.vue";
import DockerDetailPane, { type DockerDetailTab } from "./DockerDetailPane.vue";
import DockerLogsPane from "./DockerLogsPane.vue";
import DockerFilesPane from "./DockerFilesPane.vue";
import DockerTerminalPane from "./DockerTerminalPane.vue";
import DockerMonitorPane from "./DockerMonitorPane.vue";
import DockerViewTabs from "./DockerViewTabs.vue";
import DockerResourceViews from "./DockerResourceViews.vue";
import DockerContainerDialogs from "./DockerContainerDialogs.vue";
import type { DockerCreateContainerRequest } from "../lib/dockerCreate";
import type { DockerWindowView } from "../lib/dockerResources";
import { useDockerContainers, type DockerInspectSummary } from "../composables/useDockerContainers";

const props = defineProps<{
  t: (key: string, values?: Record<string, string | number>) => string;
  /** 工作台当前连接的 SSH 会话（App 传入）：绑定一律以工作台为准。 */
  sessionId?: string;
  connectionId?: string;
  /** 当前工作台目标：显式本机模式不得被其他存活 SSH 会话覆盖。 */
  targetMode?: "ssh" | "local";
}>();

const emit = defineEmits<{ close: [] }>();

const {
  mode,
  containers,
  available,
  needsSudo,
  loading,
  listError,
  pollPaused,
  statsSnapshot,
  statsHistories,
  statsError,
  engineSettings,
  applyEngineSettings,
  setSudoMode,
  busyContainerId,
  actionError,
  confirmTarget,
  confirmBusy,
  confirmAction,
  requestAction,
  creating,
  createError,
  createContainer,
  renamingId,
  renameError,
  renameContainer,
  commitTarget,
  commitBusy,
  commitError,
  requestCommit,
  closeCommit,
  submitCommit,
  refresh,
  retryPolling,
  dockerParams,
} = useDockerContainers({
  sessionId: () => props.sessionId,
  connectionId: () => props.connectionId,
  targetMode: () => props.targetMode,
});

// 一级视图 / 全局刷新信号：资源与引擎视图按需懒加载，页头刷新与引擎设置变更通过 refreshSignal 重采。
const view = ref<DockerWindowView>("containers");
const refreshSignal = ref(0);

function refreshAll(): void {
  refreshSignal.value += 1;
  void refresh();
}

function onApplyEngineSettings(settings: Parameters<typeof applyEngineSettings>[0]): void {
  applyEngineSettings(settings);
  refreshSignal.value += 1;
}

function onSetSudoMode(enabled: boolean): void {
  setSudoMode(enabled);
  refreshSignal.value += 1;
}

// —— 创建 / 重命名弹窗 ————————————————————————————————————————
const createOpen = ref(false);
const renameTarget = ref<DockerContainerRow | null>(null);

async function submitCreate(request: DockerCreateContainerRequest): Promise<void> {
  if (await createContainer(request)) createOpen.value = false;
}

function requestRename(container: DockerContainerRow): void {
  renameTarget.value = container;
}

async function submitRename(name: string): Promise<void> {
  const target = renameTarget.value;
  if (!target) return;
  if (await renameContainer(target, name)) renameTarget.value = null;
}

// 切目标时资源/引擎视图必须重采；容器列表由 useDockerContainers 自己监听 props。
watch(
  () => [props.targetMode, props.sessionId, props.connectionId],
  () => {
    refreshSignal.value += 1;
  },
);

// —— 选中 / 页签（显式点击与首轮自动打开分开，轮询不抢用户选择）——————
const selectedId = ref("");
const activeTab = ref<DockerDetailTab>("logs");
const visitedTabs = ref<DockerDetailTab[]>(["logs"]);
/** 首轮自动打开只发生一次；用户收起详情后轮询/刷新不再重开。 */
const autoOpened = ref(false);

const selected = computed<DockerContainerRow | undefined>(() =>
  containers.value.find((container) => container.id === selectedId.value),
);

function rememberTab(tab: DockerDetailTab): void {
  if (!visitedTabs.value.includes(tab)) visitedTabs.value = [...visitedTabs.value, tab];
}

function selectContainer(container: DockerContainerRow): void {
  const wasOpen = selected.value !== undefined;
  selectedId.value = container.id;
  autoOpened.value = true;
  if (!wasOpen) activeTab.value = "logs";
  rememberTab(activeTab.value);
}

function openContainerTab(container: DockerContainerRow, tab: DockerDetailTab): void {
  selectedId.value = container.id;
  activeTab.value = tab;
  autoOpened.value = true;
  rememberTab(tab);
}

const openLogsTab = (container: DockerContainerRow) => openContainerTab(container, "logs");
const openFilesTab = (container: DockerContainerRow) => openContainerTab(container, "files");
const openTerminalTab = (container: DockerContainerRow) => openContainerTab(container, "terminal");

function onDetailTab(tab: DockerDetailTab): void {
  activeTab.value = tab;
  rememberTab(tab);
}

function closeDetail(): void {
  selectedId.value = "";
  // 收起详情后再打开从日志页开始，避免隐藏的文件/终端页签在后台预取。
  visitedTabs.value = ["logs"];
  activeTab.value = "logs";
}

watch(
  containers,
  (list) => {
    if (selectedId.value && !list.some((container) => container.id === selectedId.value)) {
      selectedId.value = "";
    }
    if (!list.length || autoOpened.value || selectedId.value) return;
    autoOpened.value = true;
    const first = list.find((container) => container.state === "running") ?? list[0];
    selectedId.value = first.id;
    activeTab.value = "logs";
  },
  { immediate: true },
);

watch(activeTab, rememberTab);

// 工作台切目标：清掉上一台主机的选中/自动打开标记，等新列表落地再自动开。
watch(
  () => [props.targetMode, props.sessionId, props.connectionId],
  () => {
    autoOpened.value = false;
    selectedId.value = "";
  },
);

// —— 日志快照（docker/logs；实时流在 DockerLogsPane 内）——————————
const LOGS_TIMEOUT_MS = 35_000;
const logsText = ref("");
const logsMeta = ref<DockerInspectSummary | null>(null);
const logsBusy = ref(false);
const logsError = ref("");
const logsTail = ref("200");
/** 快速换容器/切页签时作废旧快照响应，避免慢请求覆盖新容器的日志。 */
let logsRevision = 0;

async function loadLogs(): Promise<void> {
  const target = selected.value;
  if (!target) return;
  const revision = ++logsRevision;
  logsBusy.value = true;
  logsError.value = "";
  try {
    const payload = await window.dbxPlugin.invoke<{ logs?: string; container?: DockerInspectSummary | null }>(
      "docker/logs",
      dockerParams({ containerId: target.id, tail: Number(logsTail.value) || 200 }),
      { timeoutMs: LOGS_TIMEOUT_MS },
    );
    if (revision !== logsRevision) return;
    logsText.value = typeof payload.logs === "string" ? payload.logs : "";
    logsMeta.value = payload.container && typeof payload.container === "object" ? payload.container : null;
  } catch (cause) {
    if (revision !== logsRevision) return;
    logsError.value = cause instanceof Error ? cause.message : String(cause);
  } finally {
    if (revision === logsRevision) logsBusy.value = false;
  }
}

watch(selectedId, () => {
  logsRevision += 1;
  logsText.value = "";
  logsMeta.value = null;
  logsError.value = "";
});

// 切到日志页/换容器时补一次快照；其余页签不触发 docker/logs。
watch([selectedId, activeTab], ([id, tab]) => {
  if (id && tab === "logs") void loadLogs();
});

function onTailChange(value: string): void {
  logsTail.value = value;
  void loadLogs();
}

const selectedStats = computed(() => {
  const target = selected.value;
  if (!target) return null;
  // sidecar 的 stats 行可能用 12 位短 id（docker stats 原样）而列表是 64 位
  // 全 id；名称兜底覆盖被引擎改写 id 的情况。
  const stats = statsSnapshot.value.stats.filter(
    (stat) =>
      stat.containerId === target.id ||
      target.id.startsWith(stat.containerId) ||
      (target.name !== "" && stat.name === target.name),
  );
  return { ...statsSnapshot.value, stats };
});

/** 选中容器的趋势序列：键与快照同一份容器 id（可能是 12 位短 id）。 */
const selectedHistory = computed(() => {
  const stat = selectedStats.value?.stats[0];
  return stat ? statsHistories.value[stat.containerId] ?? [] : [];
});

// —— 分栏宽度（拖拽 + 方向键；夹取 25–70）—————————————————————
const DEFAULT_LIST_WIDTH = 32;
const MIN_LIST_WIDTH = 25;
const MAX_LIST_WIDTH = 70;
const listWidth = ref(DEFAULT_LIST_WIDTH);
const bodyRef = ref<HTMLElement | null>(null);

function clampWidth(value: number): number {
  return Math.min(MAX_LIST_WIDTH, Math.max(MIN_LIST_WIDTH, value));
}

function setListWidth(value: number): void {
  listWidth.value = clampWidth(Math.round(value * 10) / 10);
}

let dragStartX = 0;
let dragStartWidth = DEFAULT_LIST_WIDTH;
let dragging = false;

function onPointerMove(event: PointerEvent): void {
  const rect = bodyRef.value?.getBoundingClientRect();
  if (!dragging || !rect || !rect.width) return;
  setListWidth(dragStartWidth + ((event.clientX - dragStartX) / rect.width) * 100);
}

function stopDrag(): void {
  if (!dragging) return;
  dragging = false;
  window.removeEventListener("pointermove", onPointerMove);
  window.removeEventListener("pointerup", stopDrag);
  window.removeEventListener("pointercancel", stopDrag);
}

function startDrag(event: PointerEvent): void {
  dragging = true;
  dragStartX = event.clientX;
  dragStartWidth = listWidth.value;
  window.addEventListener("pointermove", onPointerMove);
  window.addEventListener("pointerup", stopDrag);
  window.addEventListener("pointercancel", stopDrag);
}

function onDividerKeydown(event: KeyboardEvent): void {
  const step = event.shiftKey ? 6 : 2;
  if (event.key === "ArrowLeft") setListWidth(listWidth.value - step);
  else if (event.key === "ArrowRight") setListWidth(listWidth.value + step);
  else return;
  event.preventDefault();
}

onScopeDispose(stopDrag);
</script>

<template>
  <section class="docker-float" :aria-label="props.t('docker.title')">
    <DockerWindowHeader
      :t="props.t"
      :mode="mode"
      :available="available"
      :container-count="view === 'containers' ? containers.length : 0"
      :engine-settings="engineSettings"
      :poll-paused="pollPaused"
      :loading="loading"
      :can-create="view === 'containers' && available === true"
      @refresh="refreshAll"
      @retry-polling="retryPolling"
      @set-sudo="onSetSudoMode"
      @apply-settings="onApplyEngineSettings"
      @create="createOpen = true"
      @close="emit('close')"
    />

    <DockerViewTabs :t="props.t" :active="view" @select="view = $event" />

    <template v-if="view === 'containers'">
      <p v-if="pollPaused" class="docker-hint docker-hint-warn">{{ props.t("docker.pollStopped") }}</p>
      <p v-if="listError && !pollPaused" class="docker-hint docker-hint-warn" :title="listError">
        {{ props.t("docker.listFailed") }}
      </p>
      <p v-if="actionError" class="docker-hint docker-hint-error" :title="actionError">
        {{ props.t("docker.actionFailed", { error: actionError }) }}
      </p>

      <p v-if="loading && available === null" class="docker-empty">
        <Loader2 class="spinning" />{{ props.t("docker.loading") }}
      </p>

      <div v-else-if="available === false" class="docker-empty docker-unavailable">
        <p class="docker-empty-title">{{ props.t("docker.unavailableTitle") }}</p>
        <p class="docker-empty-hint">
          <template v-if="mode === 'ssh' && engineSettings.sudo && needsSudo">{{ props.t("docker.sudoModeFailed") }}</template>
          <template v-else-if="!needsSudo">{{ props.t("docker.unavailableMissing") }}</template>
          <template v-else-if="mode === 'local'">{{ props.t("docker.unavailableSudoLocal") }}</template>
          <template v-else>{{ props.t("docker.unavailableSudo") }}</template>
        </p>
      </div>

      <div v-else ref="bodyRef" class="docker-float-body">
        <div class="docker-list-pane" :style="{ flexBasis: selected ? `${listWidth}%` : '100%' }">
          <DockerContainerList
            :t="props.t"
            :containers="containers"
            :busy-ids="busyContainerId ? [busyContainerId] : []"
            :selected-id="selectedId"
            @select="selectContainer"
            @action="requestAction"
            @logs="openLogsTab"
            @files="openFilesTab"
            @terminal="openTerminalTab"
            @rename="requestRename"
      @commit="requestCommit"
          />
        </div>

        <template v-if="selected">
          <div
            class="docker-divider"
            role="separator"
            aria-orientation="vertical"
            aria-valuemin="25"
            aria-valuemax="70"
            :aria-valuenow="Math.round(listWidth)"
            tabindex="0"
            data-test="docker-divider"
            @pointerdown.prevent="startDrag"
            @keydown="onDividerKeydown"
          />
          <DockerDetailPane
            :t="props.t"
            :container="selected"
            :active-tab="activeTab"
            @update:active-tab="onDetailTab"
            @close="closeDetail"
          >
            <template #logs>
              <DockerLogsPane
                :key="`${selected.id}-logs`"
                :t="props.t"
                :active="activeTab === 'logs'"
                :target="selected"
                :text="logsText"
                :meta="logsMeta"
                :busy="logsBusy"
                :error="logsError"
                :tail="logsTail"
                :stream-base="dockerParams()"
                @update:tail="onTailChange"
                @refresh="loadLogs"
              />
            </template>
            <template #files>
              <DockerFilesPane
                v-if="visitedTabs.includes('files')"
                :key="`${selected.id}-files`"
                :t="props.t"
                :target="selected"
                :params="dockerParams"
              />
            </template>
            <template #terminal>
              <DockerTerminalPane
                v-if="visitedTabs.includes('terminal')"
                :key="`${selected.id}-terminal`"
                :t="props.t"
                :target="selected"
                :params="dockerParams"
                :active="activeTab === 'terminal'"
              />
            </template>
            <template #monitor>
              <DockerMonitorPane
                v-if="selectedStats && selectedStats.stats.length"
                :t="props.t"
                :snapshot="selectedStats"
                :history="selectedHistory"
                :error="statsError"
              />
              <p v-else class="docker-empty">{{ props.t("docker.statsUnavailable") }}</p>
            </template>
          </DockerDetailPane>
        </template>
      </div>
    </template>

    <DockerResourceViews
      v-else
      :t="props.t"
      :view="view"
      :params="dockerParams"
      :refresh-signal="() => refreshSignal"
      :cli="engineSettings.cli"
      @pruned="refreshAll"
    />

    <DockerActionConfirmDialog
      :t="props.t"
      :target="confirmTarget"
      :busy="confirmBusy"
      :cli="engineSettings.cli"
      @confirm="confirmAction"
    />

    <DockerContainerDialogs
      :t="props.t"
      :create-open="createOpen"
      :creating="creating"
      :create-error="createError"
      :params="dockerParams"
      :rename-target="renameTarget"
      :commit-target="commitTarget"
      :commit-busy="commitBusy"
      :commit-error="commitError"
      :renaming-id="renamingId"
      :rename-error="renameError"
      @close-create="createOpen = false"
      @submit-create="submitCreate"
      @close-rename="renameTarget = null"
      @submit-rename="submitRename"
      @close-commit="closeCommit"
      @submit-commit="submitCommit"
    />
  </section>
</template>

<style scoped>
.docker-float {
  position: absolute;
  z-index: 10;
  top: 8px;
  right: 8px;
  display: flex;
  width: min(1040px, calc(100% - 16px));
  height: min(680px, calc(100% - 16px));
  min-height: 320px;
  flex-direction: column;
  overflow: hidden;
  border: 1px solid var(--border);
  border-radius: 14px;
  background: var(--popover);
  box-shadow: var(--shadow-popover);
}

.docker-float-body {
  display: flex;
  min-height: 0;
  flex: 1 1 auto;
}

.docker-list-pane {
  display: flex;
  min-width: 0;
  min-height: 0;
  flex-direction: column;
  flex-grow: 0;
  flex-shrink: 0;
  overflow: auto;
  padding: 0 2px 6px 4px;
}

.docker-divider {
  position: relative;
  flex: 0 0 7px;
  cursor: col-resize;
  touch-action: none;
}

.docker-divider::after {
  position: absolute;
  top: 0;
  bottom: 0;
  left: 3px;
  border-left: 1px solid var(--border);
  content: "";
}

.docker-divider:hover::after,
.docker-divider:focus-visible::after {
  border-left: 2px solid var(--accent, #3b82f6);
}

.docker-divider:focus-visible {
  outline: none;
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
  /* 不可用原因是要读的正文，不再随空态整体压暗。 */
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

.docker-hint-warn {
  opacity: 0.85;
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
