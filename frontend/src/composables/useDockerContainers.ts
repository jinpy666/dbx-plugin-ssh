// Docker 容器数据面（自 DockerPanel 抽出）：会话解析、10s 列表轮询
// （3 连败自动停轮询）、引擎连接设置（按连接持久化）、docker/stats 轮询与
// 生命周期动作（start/stop/restart 直发；kill/rm 强制确认）。
//
// 视图只消费 refs；dock 浮窗（DockerWindow）负责选中态/页签/分栏。
// 只读采集走 docker/list；动作走 docker/action（后端负责白名单、容器 id 门、
// 只读连接拒绝、执行前审计与 Quick Sudo 回落）。会话绑定以工作台为准，
// 缺省才回落“最近存活会话”，最后回落本机 daemon（target:"local"）。
import { onMounted, onScopeDispose, onUnmounted, ref, watch } from "vue";
import type { DockerContainerRow } from "../components/DockerContainerList.vue";
import { useDockerStats } from "./useDockerStats";
import { normalizeBatchTargets } from "../lib/batchSend";
import { dockerListPayload } from "../lib/dockerListPayload";
import {
  dockerEngineParams,
  loadDockerEngineSettings,
  saveDockerEngineSettings,
  type DockerEngineSettings,
} from "../lib/dockerEngine";
import {
  confirmDockerAction,
  requestDockerAction,
  type DockerActionDispatch,
  type DockerActionName,
  type DockerActionTarget,
} from "../lib/dockerActions";
import type { DockerCreateContainerRequest } from "../lib/dockerCreate";

export type DockerContainer = DockerContainerRow;

export interface DockerCommitRequest {
  repository: string;
  tag: string;
  message: string;
  pause: boolean;
}

interface DockerCreateResult {
  id: string;
}

interface DockerRenameResult {
  success: boolean;
}

interface DockerCloneResult {
  id: string;
}

export interface DockerInspectSummary {
  id: string;
  name: string;
  image: string;
  status: string;
  running: boolean;
  startedAt: string;
  health: string | null;
  restartPolicy: string;
}

type PanelMode = "ssh" | "local";

const POLL_MS = 10_000;
const POLL_MAX_FAILURES = 3;
const LIST_TIMEOUT_MS = 20_000;
const ACTION_TIMEOUT_MS = 70_000;
const CREATE_TIMEOUT_MS = 130_000;
const CLONE_TIMEOUT_MS = 140_000;
const COMMIT_TIMEOUT_MS = 320_000;
const RENAME_TIMEOUT_MS = 40_000;

export interface DockerContainersOptions {
  /** 工作台当前连接的 SSH 会话；缺省回落最近存活会话。 */
  sessionId?: () => string | undefined;
  connectionId?: () => string | undefined;
  /** 当前工作台目标：显式本机模式不得被其他存活 SSH 会话覆盖。 */
  targetMode?: () => "ssh" | "local" | undefined;
}

export function useDockerContainers(options: DockerContainersOptions = {}) {
  // —— 会话解析（工作台会话优先；无存活 SSH 会话回落本机 daemon）———————
  const sessionId = ref("");
  const mode = ref<PanelMode>("ssh");

  // —— 引擎连接设置（Podman / 自定义 socket / tcp host）—————————————
  // 按连接持久化（connectionId 为键，local 模式 "local"）；随每次 docker 家族
  // invoke 以 cli/socket/host 附加参数下发，sidecar 负责归一与最终校验。
  const connectionKey = ref("");
  const engineSettings = ref<DockerEngineSettings>({ ...loadDockerEngineSettings("") });

  function adoptConnection(connectionId: string): void {
    const nextKey = connectionId || "local";
    if (nextKey === connectionKey.value) return;
    connectionKey.value = nextKey;
    engineSettings.value = loadDockerEngineSettings(nextKey);
  }

  /** 引擎设置弹层（DockerEngineSettings）回传的已校验草稿：落盘即生效并重采
   * 列表；弹层内草稿/校验状态随子组件，父层只持权威态。 */
  function applyEngineSettings(settings: DockerEngineSettings): void {
    engineSettings.value = settings;
    saveDockerEngineSettings(connectionKey.value, settings);
    void refresh();
  }

  /** 页头 sudo 开关：SSH 下把显式提权模式持久化到当前连接并立即重采；
   * local 目标没有提权语义（开关在视图层禁用），直接忽略。 */
  function setSudoMode(enabled: boolean): void {
    if (mode.value === "local") return;
    const next: DockerEngineSettings = { ...engineSettings.value, sudo: enabled === true };
    engineSettings.value = next;
    saveDockerEngineSettings(connectionKey.value, next);
    void refresh();
  }

  async function resolveMode(): Promise<PanelMode> {
    // 本地工作台由 App 明确标记：不能被其他存活 SSH 会话覆盖。
    if (options.targetMode?.() === "local") {
      sessionId.value = "";
      mode.value = "local";
      adoptConnection("");
      return "local";
    }
    // 工作台绑定会话优先（#168）：有 sessionId 就严格绑定本工作台的连接，
    // 绝不按“全局最新会话”猜测其他机器。
    const bound = options.sessionId?.() ?? "";
    if (bound) {
      sessionId.value = bound;
      mode.value = "ssh";
      adoptConnection(options.connectionId?.() || "");
      return "ssh";
    }
    if (options.targetMode?.() === "ssh") {
      // The workbench is explicitly bound to SSH: losing the session must
      // surface an error, never retarget another live session or the local
      // daemon. Return an empty session so the RPC fails loudly.
      sessionId.value = "";
      mode.value = "ssh";
      adoptConnection(options.connectionId?.() || "");
      return "ssh";
    }
    if (mode.value === "ssh" && sessionId.value) {
      return "ssh";
    }
    try {
      const response = await window.dbxPlugin.invoke<{ sessions: unknown }>("ssh/sessions/list");
      const targets = normalizeBatchTargets(response.sessions)
        .filter((target) => target.connected !== false)
        .sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0));
      if (targets.length) {
        sessionId.value = targets[0].sessionId;
        mode.value = "ssh";
        adoptConnection(targets[0].connectionId);
        return "ssh";
      }
    } catch {
      // 会话枚举失败（旧 sidecar 等）同样回落本机探测。
    }
    mode.value = "local";
    adoptConnection("");
    return "local";
  }

  /** 按当前模式组装 docker 家族参数：local 不需要 sessionId；引擎设置随行。 */
  function dockerParams(extra: Record<string, unknown> = {}): Record<string, unknown> {
    const base =
      mode.value === "local"
        ? { target: "local" as const, ...extra }
        : { sessionId: sessionId.value, ...extra };
    const engine = dockerEngineParams(engineSettings.value);
    // local 目标没有提权语义：即使存量设置残留 sudo 也不下发。
    const sudoMode = mode.value === "ssh" && engineSettings.value.sudo === true;
    if (!sudoMode) delete engine.sudo;
    // needsSudo 是只读探针结果；sudo 模式下终端同样必须走预热判定（不是授权依据）。
    return {
      ...base,
      ...engine,
      ...(needsSudo.value || sudoMode ? { needsSudo: true } : {}),
    };
  }

  // —— 列表 + 轮询（10s；3 连败停轮询，弱化空态）——————————————
  const containers = ref<DockerContainer[]>([]);
  const available = ref<boolean | null>(null);
  const needsSudo = ref(false);
  const loading = ref(false);
  const listError = ref("");
  const pollPaused = ref(false);

  let pollTimer: ReturnType<typeof setInterval> | undefined;
  let consecutiveFailures = 0;
  let targetRevision = 0;
  let refreshQueued = false;

  async function refresh(): Promise<void> {
    if (loading.value) {
      refreshQueued = true;
      return;
    }
    loading.value = true;
    const revision = targetRevision;
    try {
      await resolveMode();
      if (revision !== targetRevision) {
        refreshQueued = true;
        return;
      }
      const payload = dockerListPayload(
        await window.dbxPlugin.invoke<unknown>(
          "docker/list",
          dockerParams(),
          { timeoutMs: LIST_TIMEOUT_MS },
        ),
      );
      if (revision !== targetRevision) {
        refreshQueued = true;
        return;
      }
      containers.value = payload.containers;
      available.value = payload.available;
      needsSudo.value = payload.needsSudo;
      listError.value = "";
      consecutiveFailures = 0;
      pollPaused.value = false;
    } catch (cause) {
      if (revision !== targetRevision) {
        refreshQueued = true;
        return;
      }
      consecutiveFailures += 1;
      listError.value = cause instanceof Error ? cause.message : String(cause);
      if (consecutiveFailures >= POLL_MAX_FAILURES) stopPolling();
    } finally {
      loading.value = false;
      if (refreshQueued) {
        refreshQueued = false;
        void refresh();
      }
    }
  }

  // 工作台切换目标（本机 ↔ SSH / 换连接）：作废旧请求并重新探测，绝不把
  // 上一台主机的列表留在新目标下。
  watch(
    () => [options.targetMode?.(), options.sessionId?.(), options.connectionId?.()],
    () => {
      targetRevision += 1;
      containers.value = [];
      available.value = null;
      needsSudo.value = false;
      listError.value = "";
      void refresh();
    },
  );

  function startPolling(): void {
    stopPolling();
    pollTimer = setInterval(() => void refresh(), POLL_MS);
  }  function stopPolling(): void {
    if (pollTimer) clearInterval(pollTimer);
    pollTimer = undefined;
    if (consecutiveFailures >= POLL_MAX_FAILURES) pollPaused.value = true;
  }

  async function retryPolling(): Promise<void> {
    consecutiveFailures = 0;
    pollPaused.value = false;
    await refresh();
    if (pollPaused.value) return;
    startPolling();
  }

  onMounted(() => {
    void (async () => {
      await refresh();
      if (!pollPaused.value) startPolling();
    })();
  });

  onUnmounted(stopPolling);

  // —— 容器指标（只读，3s 轮询；页面隐藏即停）——————————————————
  const {
    snapshot: statsSnapshot,
    history: statsHistory,
    histories: statsHistories,
    error: statsError,
  } = useDockerStats({
    params: dockerParams,
    containerIds: () => containers.value.filter((c) => c.state === "running").map((c) => c.id),
    enabled: () => available.value === true,
  });

  // —— 生命周期动作（kill/rm 先确认）———————————————————————
  const busyContainerId = ref("");
  const actionError = ref("");
  const confirmTarget = ref<(DockerActionTarget & { action: DockerActionName }) | null>(null);
  const confirmBusy = ref(false);

  function requestAction(container: DockerContainer, action: DockerActionName): void {
    actionError.value = "";
    const transition = requestDockerAction({ id: container.id, name: container.name || container.id }, action);
    confirmTarget.value = transition.confirmation;
    if (transition.dispatch) void runAction(transition.dispatch);
  }

  async function runAction(dispatch: DockerActionDispatch): Promise<void> {
    await resolveMode();
    busyContainerId.value = dispatch.id;
    try {
      await window.dbxPlugin.invoke<{ success: boolean; output: string }>(
        "docker/action",
        dockerParams({ containerId: dispatch.id, action: dispatch.action }),
        { timeoutMs: ACTION_TIMEOUT_MS },
      );
      await refresh();
    } catch (cause) {
      actionError.value = cause instanceof Error ? cause.message : String(cause);
    } finally {
      busyContainerId.value = "";
    }
  }

  async function confirmAction(accepted: boolean): Promise<void> {
    const transition = confirmDockerAction(confirmTarget.value, accepted);
    confirmTarget.value = transition.confirmation;
    if (!transition.dispatch) return;
    confirmBusy.value = true;
    try {
      await runAction(transition.dispatch);
    } finally {
      confirmBusy.value = false;
    }
  }

  // —— 创建 / 重命名 / 提交镜像（破坏性写入；后端做最终校验与审计）——————————
  const creating = ref(false);
  const createError = ref("");
  const renamingId = ref("");
  const renameError = ref("");
  const commitTarget = ref<DockerContainer | null>(null);
  const commitBusy = ref(false);
  const commitError = ref("");

  async function createContainer(request: DockerCreateContainerRequest): Promise<boolean> {
    // No resolveMode here: an expired SSH session must surface an error, not
    // silently create the container on the local daemon.
    creating.value = true;
    createError.value = "";
    try {
      await window.dbxPlugin.invoke<DockerCreateResult>(
        "docker/create",
        dockerParams({ request }),
        { timeoutMs: CREATE_TIMEOUT_MS },
      );
      await refresh();
      return true;
    } catch (cause) {
      createError.value = cause instanceof Error ? cause.message : String(cause);
      return false;
    } finally {
      creating.value = false;
    }
  }

  async function renameContainer(container: DockerContainer, name: string): Promise<boolean> {
    renamingId.value = container.id;
    renameError.value = "";
    try {
      await window.dbxPlugin.invoke<DockerRenameResult>(
        "docker/rename",
        dockerParams({ containerId: container.id, name }),
        { timeoutMs: RENAME_TIMEOUT_MS },
      );
      await refresh();
      return true;
    } catch (cause) {
      renameError.value = cause instanceof Error ? cause.message : String(cause);
      return false;
    } finally {
      renamingId.value = "";
    }
  }

  function requestCommit(container: DockerContainer): void {
    commitError.value = "";
    commitTarget.value = container;
  }

  function closeCommit(): void {
    commitTarget.value = null;
    commitBusy.value = false;
    commitError.value = "";
  }

  async function submitCommit(payload: DockerCommitRequest): Promise<boolean> {
    const target = commitTarget.value;
    if (!target) return false;
    commitBusy.value = true;
    commitError.value = "";
    try {
      await window.dbxPlugin.invoke(
        "docker/commit",
        dockerParams({ containerId: target.id, ...payload }),
        { timeoutMs: COMMIT_TIMEOUT_MS },
      );
      await refresh();
      commitTarget.value = null;
      return true;
    } catch (cause) {
      commitError.value = cause instanceof Error ? cause.message : String(cause);
      return false;
    } finally {
      commitBusy.value = false;
    }
  }

  // —— 容器复制（duplicate）———————————————————————————————
  const cloneTarget = ref<DockerContainer | null>(null);
  const cloneBusy = ref(false);
  const cloneError = ref("");

  function requestClone(container: DockerContainer): void {
    cloneError.value = "";
    cloneTarget.value = container;
  }

  function closeClone(): void {
    cloneTarget.value = null;
    cloneBusy.value = false;
    cloneError.value = "";
  }

  async function submitClone(name: string): Promise<boolean> {
    const target = cloneTarget.value;
    if (!target) return false;
    cloneBusy.value = true;
    cloneError.value = "";
    try {
      await window.dbxPlugin.invoke<DockerCloneResult>(
        "docker/clone",
        dockerParams({ containerId: target.id, name }),
        { timeoutMs: CLONE_TIMEOUT_MS },
      );
      await refresh();
      cloneTarget.value = null;
      return true;
    } catch (cause) {
      cloneError.value = cause instanceof Error ? cause.message : String(cause);
      return false;
    } finally {
      cloneBusy.value = false;
    }
  }

  // kill/rm 确认弹窗的 Esc 取消：浮窗内状态不在 App 的分层 Esc 链里，而
  // DialogContent 的 @escape-key-down.prevent 又挡掉了 reka 自带关闭。
  // document 捕获阶段监听先于 App 冒泡链与 reka 触发，打开时挂、关闭即卸；
  // stopPropagation 防止同一次 Esc 再关掉浮窗。
  function onConfirmEsc(event: KeyboardEvent): void {
    if (event.key !== "Escape") return;
    event.stopPropagation();
    void confirmAction(false);
  }
  watch(confirmTarget, (target) => {
    if (target) document.addEventListener("keydown", onConfirmEsc, true);
    else document.removeEventListener("keydown", onConfirmEsc, true);
  });
  onScopeDispose(() => document.removeEventListener("keydown", onConfirmEsc, true));

  return {
    mode,
    containers,
    available,
    needsSudo,
    loading,
    listError,
    pollPaused,
    statsSnapshot,
    statsHistory,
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
    cloneTarget,
    cloneBusy,
    cloneError,
    requestClone,
    closeClone,
    submitClone,
    refresh,
    retryPolling,
    dockerParams,
  };
}
