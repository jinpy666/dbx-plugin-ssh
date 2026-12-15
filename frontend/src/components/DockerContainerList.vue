<script lang="ts">
/** 容器行（docker ps -a 字段集）；面板与列表组件共用同一形状。 */
export interface DockerContainerRow {
  id: string;
  name: string;
  image: string;
  state: string;
  status: string;
  ports: string;
  createdAt: string;
}
</script>

<script setup lang="ts">
// 容器列表（从容器面板抽出）：表格 + 行操作下拉 + 搜索/状态筛选。
// 纯粹呈现与本地过滤：轮询、动作确认、工作台都是父组件的职责，这里只上抛
// 事件；筛选/搜索是纯函数（lib/dockerContainerFilter），语义对齐参考实现
// RemoteX：空白分词 AND 搜索（标识字段支持子序列）、状态 all/running/stopped。
import { computed, onScopeDispose, ref } from "vue";
import {
  Camera,
  ChevronDown,
  Copy,
  Container,
  FolderOpen,
  Pause,
  Pencil,
  Play,
  RotateCw,
  ScrollText,
  Search,
  Square,
  Terminal,
  Trash2,
  X,
} from "@lucide/vue";
import { Popover, PopoverAnchor, PopoverContent } from "./ui/popover";
import { visibleDockerContainers, type DockerStateFilter } from "../lib/dockerContainerFilter";
import type { DockerActionName } from "../lib/dockerActions";
import { createRowMenuController } from "../lib/dockerRowMenu";
import { dockerStateClass } from "../lib/dockerState";

const props = defineProps<{
  t: (key: string, values?: Record<string, string | number>) => string;
  containers: DockerContainerRow[];
  /** 正在执行生命周期动作的容器 id（行内操作禁用，防连点）。 */
  busyIds: readonly string[];
  /** 详情区当前选中的容器（行高亮 + aria-selected）。 */
  selectedId?: string;
}>();

const emit = defineEmits<{
  action: [container: DockerContainerRow, action: DockerActionName];
  logs: [container: DockerContainerRow];
  files: [container: DockerContainerRow];
  terminal: [container: DockerContainerRow];
  rename: [container: DockerContainerRow];
  commit: [container: DockerContainerRow];
  clone: [container: DockerContainerRow];
  select: [container: DockerContainerRow];
}>();

const query = ref("");
const stateFilter = ref<DockerStateFilter>("all");
const searchActive = computed(() => query.value.trim().length > 0);
const visible = computed(() =>
  visibleDockerContainers(props.containers, stateFilter.value, query.value),
);

const rowMenu = createRowMenuController();
onScopeDispose(() => rowMenu.close());

/** reka 打开弹层默认把焦点迁入首控件；hover 开启的菜单不迁移——用户可能正在
 *  终端输入，焦点被抢走后按键（Space/Enter）会落到菜单项上误触容器操作。
 *  click/键盘/触屏开启的菜单保留默认迁移，方向键与 Esc 才能在菜单内工作。 */
function onRowMenuOpenAutoFocus(event: Event): void {
  if (rowMenu.openedByHover()) event.preventDefault();
}

function running(container: DockerContainerRow): boolean {
  return container.state === "running";
}

function paused(container: DockerContainerRow): boolean {
  return container.state === "paused";
}

function rowBusy(container: DockerContainerRow): boolean {
  return props.busyIds.includes(container.id);
}

/** 菜单选项统一入口：先收菜单再上抛（kill/rm 仍由父组件走确认弹层）。 */
function dispatchAction(container: DockerContainerRow, action: DockerActionName): void {
  rowMenu.close();
  emit("action", container, action);
}

function dispatchCommit(container: DockerContainerRow): void {
  rowMenu.close();
  emit("commit", container);
}

function dispatchClone(container: DockerContainerRow): void {
  rowMenu.close();
  emit("clone", container);
}

function dispatchRename(container: DockerContainerRow): void {
  rowMenu.close();
  emit("rename", container);
}

function dispatchOpen(container: DockerContainerRow, kind: "logs" | "files" | "terminal"): void {
  rowMenu.close();
  // 逐一 call emit：联合事件名拿不到 defineEmits 的重载。
  if (kind === "logs") emit("logs", container);
  else if (kind === "files") emit("files", container);
  else emit("terminal", container);
}
</script>

<template>
  <div class="docker-table-wrap">
    <div class="docker-list-toolbar">
      <label class="docker-search-wrap">
        <Search class="docker-search-icon" aria-hidden="true" />
        <input
          v-model="query"
          class="docker-search"
          type="search"
          :placeholder="props.t('docker.searchPlaceholder')"
          :aria-label="props.t('docker.searchPlaceholder')"
          data-test="docker-search"
        />
        <button
          v-if="searchActive"
          type="button"
          class="docker-search-clear"
          :title="props.t('docker.searchClear')"
          :aria-label="props.t('docker.searchClear')"
          @click="query = ''"
        ><X /></button>
      </label>
      <select
        v-model="stateFilter"
        class="docker-filter"
        :aria-label="props.t('docker.filterLabel')"
        data-test="docker-filter"
      >
        <option value="all">{{ props.t("docker.filterAll") }}</option>
        <option value="running">{{ props.t("docker.filterRunning") }}</option>
        <option value="stopped">{{ props.t("docker.filterStopped") }}</option>
      </select>
      <span v-if="searchActive" class="docker-match-count" data-test="docker-match-count">
        {{ visible.length }}/{{ props.containers.length }}
      </span>
    </div>

    <div v-if="visible.length" class="docker-rows" role="listbox" :aria-label="props.t('docker.title')">
      <div
        v-for="container in visible"
        :key="container.id"
        class="docker-row"
        :class="{ 'docker-row--selected': props.selectedId === container.id }"
        role="option"
        :aria-selected="props.selectedId === container.id"
        tabindex="0"
        @click="emit('select', container)"
        @keydown.enter.prevent="emit('select', container)"
        @keydown.space.prevent="emit('select', container)"
      >
        <div class="docker-row-head">
          <strong class="docker-row-name mono" :title="container.id">{{ container.name || container.id.slice(0, 12) }}</strong>
          <span class="docker-badge" :class="dockerStateClass(container.state)">{{ container.state }}</span>
          <span class="docker-row-spacer" />
          <Popover :open="rowMenu.isOpen(container.id)" @update:open="(open: boolean) => { if (!open) rowMenu.close(); }">
            <PopoverAnchor as-child>
              <button
                type="button"
                class="icon-button docker-row-trigger"
                :class="{ 'is-active': rowMenu.isOpen(container.id) }"
                :title="props.t('docker.colActions')"
                :aria-label="props.t('docker.colActions')"
                aria-haspopup="dialog"
                :aria-expanded="rowMenu.isOpen(container.id)"
                @pointerenter="rowMenu.hoverTrigger(container.id)"
                @pointerleave="rowMenu.leaveToClose()"
                @click.stop="rowMenu.toggle(container.id)"
              >
                <ChevronDown />
              </button>
            </PopoverAnchor>
            <PopoverContent
              class="docker-row-menu w-auto gap-1 p-1"
              align="end"
              :side-offset="4"
              @open-auto-focus="onRowMenuOpenAutoFocus"
              @pointerenter="rowMenu.hoverContent()"
              @pointerleave="rowMenu.leaveToClose()"
            >
              <button type="button" class="docker-row-menu-item" :disabled="running(container) || rowBusy(container)" @click="dispatchAction(container, 'start')">
                <Play />{{ props.t("docker.actionStart") }}
              </button>
              <button type="button" class="docker-row-menu-item" :disabled="!running(container) || rowBusy(container)" @click="dispatchAction(container, 'stop')">
                <Square />{{ props.t("docker.actionStop") }}
              </button>
              <button type="button" class="docker-row-menu-item" :disabled="!running(container) || rowBusy(container)" @click="dispatchAction(container, 'restart')">
                <RotateCw />{{ props.t("docker.actionRestart") }}
              </button>
              <button v-if="!paused(container)" type="button" class="docker-row-menu-item" :disabled="!running(container) || rowBusy(container)" @click="dispatchAction(container, 'pause')">
                <Pause />{{ props.t("docker.actionPause") }}
              </button>
              <button v-else type="button" class="docker-row-menu-item" :disabled="rowBusy(container)" @click="dispatchAction(container, 'unpause')">
                <Play />{{ props.t("docker.actionResume") }}
              </button>
              <button type="button" class="docker-row-menu-item docker-row-menu-item--danger" :disabled="rowBusy(container)" @click="dispatchAction(container, 'kill')">
                <X />{{ props.t("docker.actionKill") }}
              </button>
              <button type="button" class="docker-row-menu-item docker-row-menu-item--danger" :disabled="rowBusy(container)" @click="dispatchAction(container, 'rm')">
                <Trash2 />{{ props.t("docker.actionRemove") }}
              </button>
              <div class="docker-row-menu-sep" role="separator" />
              <button type="button" class="docker-row-menu-item" @click="dispatchRename(container)">
                <Pencil />{{ props.t("docker.actionRename") }}
              </button>
              <button type="button" class="docker-row-menu-item" @click="dispatchCommit(container)">
                <Camera />{{ props.t("docker.actionCommit") }}
              </button>
              <button type="button" class="docker-row-menu-item" @click="dispatchClone(container)">
                <Copy />{{ props.t("docker.actionClone") }}
              </button>
              <button type="button" class="docker-row-menu-item" @click="dispatchOpen(container, 'logs')">
                <ScrollText />{{ props.t("docker.actionLogs") }}
              </button>
              <button type="button" class="docker-row-menu-item" @click="dispatchOpen(container, 'files')">
                <FolderOpen />{{ props.t("docker.actionFiles") }}
              </button>
              <button type="button" class="docker-row-menu-item" :disabled="!running(container) || rowBusy(container)" @click="dispatchOpen(container, 'terminal')">
                <Terminal />{{ props.t("docker.actionTerminal") }}
              </button>
            </PopoverContent>
          </Popover>
        </div>
        <div class="docker-row-meta">
          <span class="docker-row-image mono" :title="container.image">{{ container.image }}</span>
          <span class="docker-row-status" :title="container.status">{{ container.status }}</span>
        </div>
        <div v-if="container.ports" class="docker-row-ports mono" :title="container.ports">{{ container.ports }}</div>
      </div>
    </div>

    <div v-else class="docker-empty-state" data-test="docker-no-match">
      <Container class="docker-empty-icon" aria-hidden="true" />
      <p class="docker-empty-title">
        {{ props.containers.length ? props.t("docker.noMatch") : props.t("docker.empty") }}
      </p>
      <p class="docker-empty-hint">
        {{ props.containers.length ? props.t("docker.noMatchHint") : props.t("docker.emptyHint") }}
      </p>
    </div>
  </div>
</template>

<style scoped>
.docker-table-wrap {
  display: flex;
  flex: 1 1 auto;
  flex-direction: column;
  min-height: 100%;
}

.docker-list-toolbar {
  display: flex;
  align-items: center;
  gap: 0.4rem;
  padding: 0.4rem 0.5rem;
  border-bottom: 1px solid var(--border, rgba(128, 128, 128, 0.25));
}

.docker-search-wrap {
  position: relative;
  display: flex;
  align-items: center;
  flex: 1 1 12rem;
  min-width: 0;
}

.docker-search-icon {
  position: absolute;
  left: 0.45rem;
  width: 0.8rem;
  height: 0.8rem;
  opacity: 0.55;
  pointer-events: none;
}

.docker-search {
  width: 100%;
  min-width: 0;
  padding: 0.25rem 1.6rem 0.25rem 1.6rem;
  border: 1px solid var(--border, rgba(128, 128, 128, 0.35));
  border-radius: var(--radius-control);
  background: transparent;
  color: inherit;
  font-size: 11px;
}

.docker-search::-webkit-search-cancel-button {
  display: none;
}

.docker-search-clear {
  position: absolute;
  right: 0.3rem;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 1rem;
  height: 1rem;
  padding: 0;
  border: 0;
  background: transparent;
  color: inherit;
  opacity: 0.6;
  cursor: pointer;
}

.docker-search-clear:hover {
  opacity: 1;
}

.docker-search-clear svg {
  width: 0.75rem;
  height: 0.75rem;
}

.docker-filter {
  flex: none;
  padding: 0.25rem 0.3rem;
  border: 1px solid var(--border, rgba(128, 128, 128, 0.35));
  border-radius: 6px;
  background: transparent;
  color: inherit;
  font-size: 11px;
}

.docker-match-count {
  flex: none;
  font-size: 10px;
  font-variant-numeric: tabular-nums;
  opacity: 0.65;
}

.docker-rows {
  display: flex;
  flex-direction: column;
  gap: 2px;
  padding: 2px;
}

.docker-row {
  display: flex;
  flex-direction: column;
  gap: 2px;
  border: 1px solid transparent;
  border-radius: var(--radius-lg);
  padding: 6px 8px;
  outline: none;
  cursor: pointer;
}

.docker-row:hover {
  background: color-mix(in srgb, var(--accent) 45%, transparent);
}

.docker-row--selected {
  border-color: color-mix(in srgb, var(--accent, #3b82f6) 40%, transparent);
  background: color-mix(in srgb, var(--accent) 62%, transparent);
}

.docker-row:focus-visible {
  outline: 2px solid var(--accent, #3b82f6);
  outline-offset: -2px;
}

.docker-row-head {
  display: flex;
  min-width: 0;
  align-items: center;
  gap: 6px;
}

.docker-row-name {
  min-width: 0;
  flex: 1 1 auto;
  overflow: hidden;
  font-size: 12px;
  font-weight: 600;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.docker-row-spacer {
  flex: 0 0 auto;
}

.docker-row-meta {
  display: flex;
  min-width: 0;
  gap: 8px;
  font-size: 10px;
  opacity: 0.7;
}

.docker-row-image {
  min-width: 0;
  max-width: 55%;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.docker-row-status {
  min-width: 0;
  flex: 1 1 auto;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.docker-row-ports {
  overflow: hidden;
  font-size: 10px;
  opacity: 0.55;
  text-overflow: ellipsis;
  white-space: nowrap;
}

/* 行操作悬浮下拉：触发器（⌄）+ hover 菜单。 */
.docker-row-trigger svg {
  width: 14px;
  height: 14px;
}

.docker-row-menu-item {
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  padding: 5px 8px;
  border: 0;
  border-radius: 4px;
  background: none;
  color: inherit;
  font: inherit;
  font-size: 12px;
  text-align: left;
  white-space: nowrap;
  cursor: pointer;
}

.docker-row-menu-item svg {
  width: 14px;
  height: 14px;
  flex-basis: 14px;
  opacity: 0.75;
}

.docker-row-menu-item:hover:not(:disabled),
.docker-row-menu-item:focus-visible {
  background: color-mix(in srgb, var(--foreground) 8%, transparent);
  outline: none;
}

.docker-row-menu-item:disabled {
  opacity: 0.45;
  cursor: default;
}

.docker-row-menu-item--danger:hover:not(:disabled),
.docker-row-menu-item--danger:focus-visible {
  background: color-mix(in srgb, var(--danger, #d64545) 16%, transparent);
  color: var(--danger, #d64545);
}

.docker-row-menu-sep {
  height: 1px;
  margin: 3px 6px;
  background: var(--border, rgba(128, 128, 128, 0.25));
}

.docker-badge {
  display: inline-block;
  padding: 0 6px;
  border-radius: 8px;
  font-size: 11px;
  line-height: 16px;
  background: rgba(128, 128, 128, 0.18);
}

.docker-state-running {
  background: rgba(34, 160, 94, 0.22);
}

.docker-state-exited,
.docker-state-created,
.docker-state-removing,
.docker-state-unknown {
  background: rgba(128, 128, 128, 0.18);
}

.docker-state-paused,
.docker-state-restarting {
  background: rgba(217, 154, 35, 0.25);
}

.docker-state-dead {
  background: rgba(214, 69, 69, 0.25);
}

.docker-empty-state {
  display: flex;
  flex: 1 1 auto;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 0.35rem;
  padding: 2rem 1rem;
  text-align: center;
}

.docker-empty-icon {
  width: 2rem;
  height: 2rem;
  margin-bottom: 0.2rem;
  opacity: 0.35;
}

.docker-empty-title {
  margin: 0;
  font-size: 13px;
  font-weight: 600;
}

.docker-empty-hint {
  max-width: 22rem;
  margin: 0;
  font-size: 12px;
  line-height: 1.5;
  opacity: 0.65;
}

</style>
