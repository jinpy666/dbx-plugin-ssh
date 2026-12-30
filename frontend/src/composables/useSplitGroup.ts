// #327 多连接分屏组：从 useSplitPanes 抽出（结构预算），只依赖其注入的窗格状态。
import type { Ref } from "vue";
import { randomUUID } from "../lib/uuid";
import { SPLIT_GROUP_MAX } from "../lib/splitGroup";
import { createPaneRuntime, type SplitFrameRouter } from "./useSplitFrameRouter";
import type { SplitPaneInternal, SplitPaneRecord, UseSplitPanesDeps } from "./useSplitPanes";

/** 分屏组开窗并发：避免 19 个 SSH 握手同时压垮 sidecar/堡垒机。 */
const SPLIT_GROUP_OPEN_CONCURRENCY = 4;

/** 分屏组目标连接（由监控面板经 workbench context.plugin.splitConnections 传入）。 */
export interface SplitConnectionTarget {
  id: string;
  name?: string;
  /** 面板侧已知的宿主连接态；false 时先 reopenConnection 回推凭据再开会话。 */
  connected?: boolean;
}

export interface SplitGroupOpenResult {
  opened: number;
  failed: Array<{ id: string; name: string; error: string }>;
  /** 未开窗的目标数（主连接自身 / 重复 / 无 id / 超过上限）。 */
  skipped: number;
}

export interface SplitGroupContext {
  deps: UseSplitPanesDeps;
  panes: Ref<SplitPaneRecord[]>;
  splitOpen: Ref<boolean>;
  internals: Map<string, SplitPaneInternal>;
  /** 帧路由：新开会话登记进 sessionId 索引（后端改写会话 id 时重绑）。 */
  router: SplitFrameRouter;
  markPaneClosed: (paneId: string, message: string, state?: string) => void;
}

/**
 * #327 多连接分屏组：把 `targets` 各自的会话并入本工作台窗格组（主窗格 + 副屏，
 * 合计 ≤ SPLIT_GROUP_MAX）。每个目标走独立 `ssh/session/open`（不复用主会话
 * transport——目标是别的主机）；窗格记录同步登记后再受限并发开会话，
 * 失败只让该窗格落断开态（带错误文案），不回滚其余窗格。目标连接面板侧
 * 标记未连接、或首次开会话失败时，经 deps.reopenConnection 回推凭据后重试一次。
 */
export async function openSplitGroupPanes(ctx: SplitGroupContext, targets: SplitConnectionTarget[]): Promise<SplitGroupOpenResult> {
  const { deps, panes, splitOpen, internals, router, markPaneClosed } = ctx;
  const workbenchId = deps.workbenchId();
  const mainConnectionId = deps.connectionId();
  const result: SplitGroupOpenResult = { opened: 0, failed: [], skipped: 0 };
  if (!workbenchId || !deps.isSshMode()) {
    deps.notify(deps.t("splitPaneSshOnly"));
    return result;
  }
  const seen = new Set<string>(mainConnectionId ? [mainConnectionId] : []);
  const unique: SplitConnectionTarget[] = [];
  for (const target of targets) {
    if (!target?.id || seen.has(target.id)) continue;
    seen.add(target.id);
    unique.push(target);
  }
  const quota = Math.max(SPLIT_GROUP_MAX - 1 - panes.value.length, 0);
  const accepted = unique.slice(0, quota);
  result.skipped = Math.max(targets.length - accepted.length, 0);
  if (!accepted.length) {
    if (result.skipped) deps.notify(deps.t("splitGroupSkipped", { count: result.skipped, max: SPLIT_GROUP_MAX }));
    return result;
  }
  const jobs = accepted.map((target) => {
    const sessionId = randomUUID();
    const paneId = randomUUID();
    const record: SplitPaneRecord = {
      id: paneId,
      sessionId,
      terminalKey: sessionId,
      connectionId: target.id,
      ownerWorkbenchId: workbenchId,
      title: target.name?.trim() || target.id,
      subtitle: "",
      mirrored: false,
      state: "connecting",
      error: "",
    };
    const internal: SplitPaneInternal = { record, runtime: createPaneRuntime(paneId) };
    internals.set(paneId, internal);
    router.bindSession(sessionId, internal);
    return { target, record, paneId, sessionId };
  });
  panes.value = [...panes.value, ...jobs.map((job) => job.record)];
  splitOpen.value = true;

  const openSession = (job: (typeof jobs)[number]) =>
    deps.invoke<{ sessionId?: string }>("ssh/session/open", {
      connectionId: job.target.id,
      workbenchId,
      requestedSessionId: job.sessionId,
      reuseAuthenticatedTransport: false,
      ...deps.spawnDimensions(),
    }, { timeoutMs: 120_000 });

  const runJob = async (job: (typeof jobs)[number]): Promise<void> => {
    try {
      let reopened = false;
      if (job.target.connected === false && deps.reopenConnection) {
        // 回推凭据失败不阻断开会话尝试（凭据可能其实已就绪）；此处只记「已尝试」。
        try {
          await deps.reopenConnection(job.target.id);
        } catch {
          /* 仍尝试 openSession */
        }
        reopened = true;
      }
      let info: { sessionId?: string } | undefined;
      try {
        info = await openSession(job);
      } catch (first) {
        // 凭据可能尚未回推到 sidecar（面板态陈旧）：补一次 reopen 后重试，仅一次。
        if (reopened || !deps.reopenConnection) throw first;
        let ok = false;
        try {
          ok = await deps.reopenConnection(job.target.id);
        } catch {
          ok = false;
        }
        if (!ok) throw first;
        info = await openSession(job);
      }
      const actual = info?.sessionId && typeof info.sessionId === "string" ? info.sessionId : job.sessionId;
      const internal = internals.get(job.paneId);
      if (!internal || internal.record.sessionId !== job.sessionId) {
        // 打开期间窗格已被关闭或替换：closePane 发出的 close 可能早于后端建会话，
        // 这里补关实际返回的会话，避免后端会话泄漏。
        if (actual) {
          void deps.invoke("ssh/session/close", { sessionId: actual }).catch(() => undefined);
        }
        return;
      }
      if (internal.record.state !== "connecting") {
        // 打开期间控制帧已把窗格落为 closed：不要用迟到的成功回包复活它。
        if (actual) void deps.invoke("ssh/session/close", { sessionId: actual }).catch(() => undefined);
        result.failed.push({
          id: job.target.id,
          name: job.record.title,
          error: internal.record.error || deps.t("splitPaneDisconnected"),
        });
        return;
      }
      internal.record.sessionId = actual;
      internal.record.terminalKey = actual;
      internal.record.state = "connected";
      if (actual !== job.sessionId) router.bindSession(actual, internal);
      const index = panes.value.findIndex((entry) => entry.id === job.paneId);
      if (index >= 0) {
        panes.value[index] = {
          ...panes.value[index],
          sessionId: actual,
          terminalKey: actual,
          state: "connected",
        };
      }
      result.opened += 1;
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause);
      const current = internals.get(job.paneId);
      if (current && current.record.sessionId === job.sessionId) {
        markPaneClosed(job.paneId, message);
      }
      result.failed.push({ id: job.target.id, name: job.record.title, error: message });
    }
  };

  let cursor = 0;
  const worker = async () => {
    while (cursor < jobs.length) {
      const job = jobs[cursor++];
      await runJob(job);
    }
  };
  await Promise.all(Array.from({ length: Math.min(SPLIT_GROUP_OPEN_CONCURRENCY, jobs.length) }, worker));

  // notify 是单条横幅（后一条覆盖前一条）：汇总成一条，失败项带名字。
  const parts = [deps.t("splitGroupResult", { opened: result.opened, total: accepted.length })];
  if (result.failed.length) {
    parts.push(deps.t("splitGroupFailed", { count: result.failed.length, names: result.failed.map((f) => f.name).join(", ") }));
  }
  if (result.skipped) parts.push(deps.t("splitGroupSkipped", { count: result.skipped, max: SPLIT_GROUP_MAX }));
  deps.notify(parts.join(" · "));
  return result;
}
