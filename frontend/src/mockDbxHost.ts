const eventListeners = new Set<(event: DbxPluginEvent) => void>();
const binaryListeners = new Set<(event: DbxPluginBinaryEvent) => void>();
const appearanceListeners = new Set<(appearance: DbxPluginAppearance) => void>();
const contextListeners = new Set<(context: Record<string, unknown>) => void>();

import { connsFixtureCount, mockManyConnections, mockSplitConnections, mockSplitSessionOpen, mockSplitSessionsList, splitConnsFixtureCount } from "./mockConnFixtures";
import { pluginStore } from "./lib/pluginStore";
import { MOCK_CONNECT_TIMINGS, mockDockerContainerMutation, mockDockerFileDownload, mockDockerFileRead, mockDockerFilesListing, mockDockerResources, mockDockerStatsPayload, mockLatencyProbe } from "./mockDockerFixtures";

const fixtureParams = new URLSearchParams(location.search);
// ?render=dom 强制关闭终端 WebGL 加速（pluginStore 偏好，见 lib/pluginStore.ts）：
// mock walkthrough 的终端断言读 DOM 文本，WebGL 渲染下文本只存在于 GPU canvas，
// 必须锁定 DOM 渲染器路径（WebGL 自身的成功/回退由 terminalWebgl 单测覆盖）。
// 种子必须走 pluginStore（写缓存 + 写穿持久档）：App 经 store 首读，直写
// localStorage 会被水合时序吃掉（宿主档水合发生在种子写入之后也读不到）。
if (fixtureParams.get("render") === "dom") {
  // 快速输入诊断（#33/#71）：默认强制 DOM 渲染器。要复刻真实工作台的
  // WebGL 渲染路径时，把下行改为 pluginStore.setItem("ssh-terminal-webgl", "1")
  //（注意：Safari 的 vite fixture 下 WebGL 终端渲染为空白，仅 Chromium 可用）。
  pluginStore.setItem("ssh-terminal-webgl", "0");
}
// ?rw=1 模拟可写连接（默认只读），供拖放上传等写路径 UI 验证。
const writable = fixtureParams.get("rw") === "1";
// ?err=disconnect 在会话建立 4s 后模拟一次传输断开（ssh/session/state
// disconnected，单次不复发），供重连横幅/倒计时/立即重连/恢复提示的全流程 UI 验证。
// 断开定时器同时挂在 open 与 attach 两条启动路径上：默认启动走
// sessions/list → reattach，只挂 open 会让该参数在首屏完全失效（P2-1）。
const disconnectAfterMs = fixtureParams.get("err") === "disconnect" ? 4000 : 0;
let disconnectEmitted = false;
// ?err=authfail 让 ssh/session/open 抛出真实 sidecar 风格的认证失败错误串，
// 供连接失败错误提示友好化（connectError.*）的浏览器 UI 验证。
const failSessionOpen = fixtureParams.get("err") === "authfail";
// ?slow=N 把 mock ssh/session/open 延迟 N 秒才返回，供连接中卡片（旋转弧 /
// 流光动画、Cancel、Show logs 面板）的浏览器视觉验证（模拟慢拨号）。
const slowSessionOpenMs = Math.max(0, Number(fixtureParams.get("slow")) || 0) * 1000;
// ?fresh=1 让 sessions/list 返回空——首屏不走 reattach 而走 ssh/session/open，
// 供连接成功过渡动画（success 卡片）等 open 路径的浏览器视觉验证。
const freshSessionOpen = fixtureParams.get("fresh") === "1";
// ?bp=1 让 mock 远端在会话首刷后补发 `CSI ? 2004 h`（把 xterm 的
// modes.bracketedPasteMode 协商位置 1），供「远端协商开启 bracketed paste 后
// 粘贴被包裹」的走查与单测。真实远端（vim 8+）正是会话就绪后发 2004h 的形态。
const bracketedPasteFixture = fixtureParams.get("bp") === "1";
// 初始 locale 支持 ?locale= 覆盖（镜像真实桥 api.locale）；运行时经
// __dbxMockSetLocale 切换——镜像真桥 updateLocale 的"改字段 + onEvent 投递
// {type:"env", locale}"语义（真桥无 onLocaleChange 订阅，X-P2/P5 对齐），
// 供 i18n 切换链的浏览器与单测验证。
let currentLocale = fixtureParams.get("locale") || "en";
let mockWorkbenchTitle = "Production SSH";
// 与 DBX globals.css 的 :root（pearl 浅色）和 .dark 规范块保持一致。
const light = fixtureParams.get("theme") === "light";

// ?noanim=1 关闭全部 CSS 动画/过渡：截图型可视 e2e 在动画被节流的宿主里会
// 拍到停在半透明入场帧的弹层（reka fade-in 冻结在 opacity 0，弹层呈"鬼影"），
// 该参数锁定稳定终态帧，让逐弹层截图可复现。
if (fixtureParams.get("noanim") === "1") {
  const style = document.createElement("style");
  style.textContent = "*,*::before,*::after{animation:none!important;transition:none!important}";
  document.head.appendChild(style);
}

// ?local=1 simulates a host opening a connectionless local-terminal tab via the command context (plugin.mode="local-terminal");
// Connectionless local-terminal tab (HOST_PLUGIN_UI_SPEC §4/§7.1 passthrough): no
// connectionId/connection. workbenchId/restored/surface are injected by the host (mock).
const localOnlyContext = fixtureParams.get("local") === "1";
// ?quick=vnc|rdp simulates a host opening the quick-connect command context
// (open-vnc-session / open-rdp-session): connectionless workbench with
// plugin.mode=vnc|rdp — App.vue skips the SSH flow and opens the matching
// connect dialog directly (cancelling lands on the quick-connect card).
const quickFixture = fixtureParams.get("quick") === "vnc" || fixtureParams.get("quick") === "rdp"
  ? (fixtureParams.get("quick") as "vnc" | "rdp")
  : null;
// ?proto=rdp 模拟宿主连接表单 protocol=rdp：RDP 连接级门控走查（工具条 SSH-only
// 控件整类隐藏）。mock 的 rdp/start 夹具（:1574 起）会推桌面帧，可直连完成。
const protoFixture = fixtureParams.get("proto");
// ?local=1&restored=1 simulates a host-restored local-terminal tab: restore semantics (spec §7.6/§8.4)
// requires restore-without-replay — no automatic shell, just the exit shell until the user explicitly starts one.
const restoredFixture = fixtureParams.get("restored") === "1";
// ?ai=off 模拟旧宿主（无 AI 面板桥，capabilities.ai 缺省）：AI 助手全链路
// 降级走查（# 放行为 shell 注释、热键给可见提示）；缺省 ai 在位——
// host.ai.openConversation 会话请求记录进 __dbxMockAiConversations 供走查断言。
const aiPanelOn = fixtureParams.get("ai") !== "off";
// ?aipanel=1 模拟 web 运行时（openConversation 在、直连生成/推荐位缺）：
// AI 修复走面板回退路径的走查入口。
const aiCompletionOn = aiPanelOn && fixtureParams.get("aipanel") !== "1";
const aiConversations: Array<Record<string, unknown>> = [];
const aiGenerations: Array<Record<string, unknown>> = [];
const aiRecommendations: Array<Record<string, unknown>> = [];
let aiRecommendationClears = 0;
// ?aifix=1：ssh/terminal 回显改为「E/C → 失败输出（含敏感值）→ D exit 2 →
// 提示符」的 633 全链路，驱动 AI 修复条（脱敏 + 预览确认）走查。
const aiFixFixture = fixtureParams.get("aifix") === "1";
// ?surface=panel simulates the host opening this webview as the bottom dock panel
// (host §8.3 surface=panel)：dock 走查（紧凑工具条/配色快切）与跨表面外观同步
// 的截图/联动验证入口；缺省仍为 tab。bridge openWorkbench 只开 tab，不受影响。
const surfaceFixture = fixtureParams.get("surface") === "panel" ? "panel" : "tab";

// ?rdpCert=1 让 rdp/start 在拨号早期发出 connection/challenge（kind=
// rdp-certificate），供证书确认弹窗（指纹/knownHostStatus/120s 倒计时）的
// 浏览器走查；rdp/certificate/resolve(accept) 后才继续推桌面帧。
const rdpCertChallenge = fixtureParams.get("rdpCert") === "1";
// ?rdpErr=authfail 模拟 NLA 认证失败（errorKind=authentication，永不自动重试，
// 直接终态）；?rdpErr=transport 模拟传输类失败的重连退避梯子（reconnecting
// attempt 1..2 → 终态 error），供退出覆盖层与重连状态条的走查。
const rdpErrKind = fixtureParams.get("rdpErr");

// ?auth=auto 模拟 Auto 认证链（M13-A，M18 mock 补齐）：ssh/session/open 按后端
// AUTO_AUTH_ORDER（password → private-key → keyboard-interactive → agent，见
// backend/src/ssh.rs）逐方式发 ssh/auth/auto 进度事件后拨号成功（agent 兜底
// 成功，成功方式不发事件——与真实 sidecar「只报非成功阶段」一致）；
// ?auth=autofail 四个方式全败并抛聚合错误串（auto_auth_failure_message 同构）。
// 缺省不发任何认证进度事件（显式方式无回退叙事）。
const authFixture = fixtureParams.get("auth") || "";
const autoAuthActive = authFixture === "auto" || authFixture === "autofail";
interface MockAutoAuthAttempt {
  method: string;
  status: "skipped" | "failed";
  detail: string;
}
// 剧本：password 失败 → private-key 跳过（本地无私钥）→ keyboard-interactive
// 失败 → agent 分歧点（auto 成功 / autofail 失败）。覆盖 skipped/failed 两种
// 状态，事件形状镜像 backend/src/ssh.rs authenticate_auto 的 emitter.event。
const AUTO_AUTH_BASE_ATTEMPTS: MockAutoAuthAttempt[] = [
  { method: "password", status: "failed", detail: "password rejected by server" },
  { method: "private-key", status: "skipped", detail: "no private key configured for this connection" },
  { method: "keyboard-interactive", status: "failed", detail: "keyboard-interactive authentication timed out" },
];
const AUTO_AUTH_AGENT_FAILURE: MockAutoAuthAttempt = { method: "agent", status: "failed", detail: "no agent socket available" };
// 聚合失败信息（auto_auth_failure_message 同构）：skipped 带前缀、failed 只带原因。
function autoAuthFailureMessage(attempts: MockAutoAuthAttempt[]): string {
  const summary = attempts
    .map((attempt) => (attempt.status === "skipped" ? `${attempt.method} (skipped: ${attempt.detail})` : `${attempt.method} (${attempt.detail})`))
    .join("; ");
  return `SSH authentication failed in Auto mode, tried in order — ${summary}`;
}
function emitAutoAuthProgress(includeAgentFailure: boolean): void {
  const attempts = includeAgentFailure ? [...AUTO_AUTH_BASE_ATTEMPTS, AUTO_AUTH_AGENT_FAILURE] : AUTO_AUTH_BASE_ATTEMPTS;
  for (const attempt of attempts) {
    for (const listener of eventListeners) listener({
      method: "ssh/auth/auto",
      params: { operationId: "visual-auth-auto", connectionId: context.connectionId, method: attempt.method, status: attempt.status, detail: attempt.detail },
    });
  }
}

const context = quickFixture
  ? {
      plugin: { mode: quickFixture },
      workbenchId: "visual-workbench",
      restored: restoredFixture,
      surface: surfaceFixture,
    }
  : localOnlyContext
  ? {
      plugin: { mode: "local-terminal" },
      workbenchId: "visual-workbench",
      restored: restoredFixture,
      surface: surfaceFixture,
    }
  : {
  connectionId: "visual-connection",
  workbenchId: "visual-workbench",
  restored: false,
  surface: surfaceFixture,
  workbenchState: { sftpPath: "/home/demo", splitRatio: 58, paneOrder: "terminal-left", visibleColumns: ["modified", "size", "kind"] },
  // ?proto=rdp 模拟一条 RDP 连接（RDP 连接级 UI 门控走查：SSH/SFTP 专属工具
  // 条整类隐藏，连接协议由 openSession 路由到 RDP 会话）。协议形态对齐真实
  // 宿主：宿主推给 webview 的 connection 上下文【不带】external_config.protocol
  // （该字段只随 lifecycle connection/connect 走向 sidecar），前端经
  // connection/protocol 向 sidecar 查询权威协议——mock 在 invoke 分发里按
  // protoFixture 应答。此前把 protocol 塞进 external_config 的形态在真实宿主
  // 不存在，走查会漏掉「查询结果只用于当次路由」的门控缺口。
  connection: {
    name: protoFixture === "rdp" ? "Production RDP" : "Production SSH",
    host: protoFixture === "rdp" ? "rdp.demo.internal" : "192.168.1.64",
    port: protoFixture === "rdp" ? 3389 : 22,
    username: "user",
    color: "#3b82f6",
    readOnly: !writable,
    // #329 连接备注走 sidecar（connection/protocol 的 note），上下文不带
    // external_config；这里留空以覆盖真实宿主的降级路径。
    ...(autoAuthActive ? { authentication: "auto" } : {}),
  },
};
// ?tunnels=1 and ?tunnels=quick model a connection right-click workbench.
if (fixtureParams.has("tunnels")) {
  delete (context as Record<string, unknown>).connection;
  Object.assign(context, { id: "visual-connection", dbType: "ssh", name: "Production SSH" });
}
if (splitConnsFixtureCount) Object.assign(context, { plugin: { splitConnections: mockSplitConnections() } });

const appearance: DbxPluginAppearance = {
  colorScheme: light ? "light" : "dark",
  colors: light
    ? { background: "rgb(255 255 255)", foreground: "rgb(10 10 10)", muted: "rgb(245 245 245)", mutedForeground: "rgb(115 115 115)", accent: "rgb(245 245 245)", accentForeground: "rgb(23 23 23)", border: "rgb(229 229 229)", destructive: "rgb(231 0 11)" }
    : { background: "rgb(19 20 22)", foreground: "rgb(215 215 219)", muted: "rgb(42 42 45)", mutedForeground: "rgb(151 152 157)", accent: "rgb(46 47 51)", accentForeground: "rgb(221 221 226)", border: "rgb(110 110 114 / 0.28)", destructive: "rgb(243 98 95)" },
  terminal: { fontFamily: "'JetBrains Mono', 'Cascadia Mono', Consolas, monospace", fontSize: 13 },
};

// 镜像宿主 1.1 theme 通道形状（colors 反查 --color-* 令牌），与真实宿主一致。
const theme: DbxPluginTheme = {
  appearance: appearance.colorScheme,
  tokens: Object.fromEntries(
    Object.entries(appearance.colors).map(([key, value]) => [`--color-${key.replace(/([A-Z])/g, (c) => `-${c.toLowerCase()}`)}`, value]),
  ) as Record<string, string>,
};
theme.tokens["--color-primary"] = light ? "rgb(23 23 23)" : "rgb(59 130 246)";
theme.tokens["--color-primary-foreground"] = "rgb(255 255 255)";
theme.tokens["--font-mono"] = appearance.terminal.fontFamily; theme.tokens["--font-sans"] = "Inter, ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, 'Segoe UI', 'PingFang SC', 'Microsoft YaHei', 'Noto Sans CJK SC', sans-serif";
theme.tokens["--color-success"] = light ? "rgb(22 163 74)" : "rgb(74 222 128)";
theme.tokens["--color-warning"] = light ? "rgb(217 119 6)" : "rgb(251 191 36)";
theme.tokens["--color-info"] = light ? "rgb(37 99 235)" : "rgb(96 165 250)";
// The real host installs these resolved tokens on <html> before loading the
// iframe. Mirror that precedence so the plugin theme bridge does not read the
// Tailwind fallback aliases back into themselves in the visual fixture.
for (const [key, value] of Object.entries(theme.tokens)) document.documentElement.style.setProperty(key, value);
document.documentElement.dataset.dbxTheme = theme.appearance;
function terminalFrame(sequence: number, text: string) {
  const data = new TextEncoder().encode(text);
  const frame = new Uint8Array(9 + data.length);
  frame[0] = 0;
  new DataView(frame.buffer).setBigUint64(1, BigInt(sequence), false);
  frame.set(data, 9);
  return frame;
}

function base64(bytes: Uint8Array) {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

let sequence = 0;
function emitTerminal(text: string) {
  sequence += 1;
  // mock 镜像当前宿主桥的二进制事件形状（零拷贝 data 字段），与真实宿主一致。
  const event = { channel: "ssh/terminal/out/visual-session", data: terminalFrame(sequence, text) };
  for (const listener of binaryListeners) listener(event);
}

// ---- 本地终端夹具：local/terminal/* 全链路（按钮 → 633/133 标记 → 回显）----
let localSessionId = "";
let localSequence = 0;
let localExited = false;
function emitLocalTerminal(text: string) {
  if (!localSessionId) return;
  localSequence += 1;
  const event = { channel: `local/terminal/out/${localSessionId}`, data: terminalFrame(localSequence, text) };
  for (const listener of binaryListeners) listener(event);
}
function localPromptMarks(cwd: string) {
  // 与真实 shell integration 同形状：提示符只带 prompt-start（633;A/133;A）
  // + cwd；C/D 标记在回显用户命令时成对出现（见 sendBinary 的本地分支）。
  return `\u001b]633;A\u0007\u001b]133;A\u0007\u001b]633;P;Cwd=${cwd}\u0007jinpy@MacBook-Pro ~ % `;
}
function localCommandMarks(command: string) {
  // 与真实 integration 脚本一致：E（命令行）→ C（开始执行），parser 以 E 为
  // "命令开始"信号。
  return `\u001b]633;E;${command}\u0007\u001b]633;C\u0007\u001b]133;C\u0007`;
}
function localDoneMarks(code: number) {
  return `\u001b]633;D;${code}\u0007\u001b]133;D;${code}\u0007`;
}

// ---- RDP 远程桌面夹具（nyaterm-parity P3-4）：rdp/* 全链路 ----------------
// 帧补丁与 vnc/frame 同一 44 字节头（LE）+ RGBA；start 后推 connected →
// 桌面帧序列 → rdp/pointer 光标形状；?rdpCert=1 先走证书挑战、
// ?rdpErr=authfail|transport 走失败分支（见顶部参数说明）。
//
// 已知偏差（mock vs 真实 sidecar，rdp-security-review【mock 偏差】清单）：
// 已对齐 1（rdp/start 参数校验）、2/3（证书 resolve 校验 challengeId +
// 一次性 + 120s fail-closed 超时）、7（帧序号跨重连单调）。仍保留的偏差：
// - 偏差 4：mock 永不发 graceful closed 终态；transport 夹具以 error 收尾
//   后不再补发 closed（真实 rdp_session.rs 终态 error 后会补 closed）。
// - 偏差 5：rdp/list 固定 username "demo"/hasPassword true，不反映实际输入。
// - 偏差 6：rdp/clipboard 无 CF_UNICODETEXT/16 MiB/分片语义，固定 900ms 推
//   一条小文本。
// - 偏差 8：rdp/reconnect 无 generation/重新 prompt 语义（直接重拨）。
let RDP_DESKTOP_W = 320;
let RDP_DESKTOP_H = 200;

let rdpSessionId = "";
// 帧序号全局单调（mock 偏差 7）：真实 sidecar 的 frame_sequence 跨代单调，
// 前端按 `sequence <= lastSequence` 丢弃乱序补丁——mock 重连后归零会让画面
// 假死并污染走查结论。新会话有新 sessionId，单调计数跨会话无副作用。
let rdpSequence = 0;
let rdpFrameTimer = 0;
let rdpFrameCount = 0;
// 证书挑战闸门：resolve(accept=true) 后放行桌面帧（fail-closed：不 accept 不放行）。
let rdpCertGate: (() => void) | null = null;
// 一次性 challengeId（mock 偏差 2/3）：resolve 必须携带当前 id，已决/未知 id
// 报错；120s 未决 fail-closed 超时。
let rdpCertChallengeId = "";
let rdpCertTimeoutTimer = 0;

// ?autordp=1（配合 ?proto=rdp）：夹具预拨一个活的 RDP 会话，让页面加载时
// 走真实的 rdp/list 重接路径（模拟"DBX 重启后恢复活会话"的走查入口）。
if (fixtureParams.get("proto") === "rdp" && fixtureParams.get("autordp") === "1" && !rdpSessionId) {
  rdpSessionId = `visual-rdp-pre${Math.random().toString(36).slice(2, 6)}`;
  rdpDial(rdpSessionId);
}

function emitRdpState(state: string, extra: Record<string, unknown> = {}) {
  if (!rdpSessionId) return;
  for (const listener of eventListeners) listener({ method: "rdp/session/state", params: { sessionId: rdpSessionId, workbenchId: context.workbenchId, state, ...extra } });
}

/** 编码一个 44 字节 patch 头（LE）+ RGBA 负载的帧补丁（与 sidecar vnc 同构封装）。 */
function rdpFramePatch(sequence: number, x: number, y: number, width: number, height: number, payload: Uint8Array): Uint8Array {
  const frame = new Uint8Array(44 + payload.length);
  const view = new DataView(frame.buffer);
  view.setBigUint64(0, BigInt(sequence), true);
  view.setUint32(8, RDP_DESKTOP_W, true);
  view.setUint32(12, RDP_DESKTOP_H, true);
  view.setUint32(16, x, true);
  view.setUint32(20, y, true);
  view.setUint32(24, width, true);
  view.setUint32(28, height, true);
  view.setUint32(32, width * 4, true);
  view.setUint32(36, 2, true); // RGBA8888
  view.setUint32(40, payload.length, true);
  frame.set(payload, 44);
  return frame;
}

function emitRdpFrame() {
  if (!rdpSessionId) return;
  rdpSequence += 1;
  rdpFrameCount += 1;
  // 桌面底色一次整帧 + 之后一个移动色块补丁（验证增量 patch 绘制路径）。
  const tick = rdpFrameCount;
  if (tick === 1) {
    const payload = new Uint8Array(RDP_DESKTOP_W * RDP_DESKTOP_H * 4);
    for (let row = 0; row < RDP_DESKTOP_H; row += 1) {
      for (let col = 0; col < RDP_DESKTOP_W; col += 1) {
        const offset = (row * RDP_DESKTOP_W + col) * 4;
        payload[offset] = (col * 3) % 256;
        payload[offset + 1] = (row * 3) % 256;
        payload[offset + 2] = 96;
        payload[offset + 3] = 255;
      }
    }
    for (const listener of binaryListeners) listener({ channel: `rdp/frame/${rdpSessionId}`, data: rdpFramePatch(rdpSequence, 0, 0, RDP_DESKTOP_W, RDP_DESKTOP_H, payload) });
    return;
  }
  const patchW = 48;
  const patchH = 32;
  const payload = new Uint8Array(patchW * patchH * 4);
  for (let row = 0; row < patchH; row += 1) {
    for (let col = 0; col < patchW; col += 1) {
      const offset = (row * patchW + col) * 4;
      payload[offset] = 250;
      payload[offset + 1] = (col * 5) % 256;
      payload[offset + 2] = (row * 7 + tick * 5) % 256;
      payload[offset + 3] = 255;
    }
  }
  const x = 24 + ((tick * 13) % (RDP_DESKTOP_W - patchW - 48));
  const y = 24 + ((tick * 29) % (RDP_DESKTOP_H - patchH - 48));
  for (const listener of binaryListeners) listener({ channel: `rdp/frame/${rdpSessionId}`, data: rdpFramePatch(rdpSequence, x, y, patchW, patchH, payload) });
}

/** 16x16 白色箭头位图光标（RGBA + base64）：演示 rdp/pointer bitmap → CSS cursor。 */
function rdpBitmapCursor(): string {
  const size = 16;
  const rgba = new Uint8Array(size * size * 4);
  const inside = (x: number, y: number) => x <= y && y - x <= 11 && x <= 11;
  const outline = (x: number, y: number) => inside(x, y) && (!inside(x - 1, y) || !inside(x, y - 1) || !inside(x + 1, y) || !inside(x, y + 1));
  for (let row = 0; row < size; row += 1) {
    for (let col = 0; col < size; col += 1) {
      const offset = (row * size + col) * 4;
      if (outline(col, row)) {
        rgba[offset] = 16; rgba[offset + 1] = 16; rgba[offset + 2] = 18; rgba[offset + 3] = 255;
      } else if (inside(col, row)) {
        rgba[offset] = 255; rgba[offset + 1] = 255; rgba[offset + 2] = 255; rgba[offset + 3] = 255;
      }
    }
  }
  return base64(rgba);
}

function stopRdpFrames() {
  if (rdpFrameTimer) {
    window.clearInterval(rdpFrameTimer);
    rdpFrameTimer = 0;
  }
}

/** 拨号成功后的桌面流：connected → 底帧+补丁 → 指针/位图光标。 */
function rdpStartDesktop(sessionId: string) {
  if (rdpSessionId !== sessionId) return;
  // rdpSequence 不归零（mock 偏差 7）：跨重连单调，对齐真实 frame_sequence。
  rdpFrameCount = 0;
  emitRdpState("connected");
  setTimeout(() => {
    if (rdpSessionId !== sessionId) return;
    emitRdpFrame();
    rdpFrameTimer = window.setInterval(() => {
      if (rdpFrameCount >= 12) {
        stopRdpFrames();
        return;
      }
      emitRdpFrame();
    }, 120);
    for (const listener of eventListeners) listener({ method: "rdp/pointer", params: { sessionId, type: "position", x: 160, y: 100 } });
    setTimeout(() => {
      if (rdpSessionId !== sessionId) return;
      for (const listener of eventListeners) listener({ method: "rdp/pointer", params: { sessionId, type: "bitmap", width: 16, height: 16, hotspotX: 0, hotspotY: 0, rgbaBase64: rdpBitmapCursor() } });
    }, 1600);
    setTimeout(() => {
      if (rdpSessionId !== sessionId) return;
      for (const listener of eventListeners) listener({ method: "rdp/clipboard", params: { sessionId, text: "hello from rdp fixture" } });
    }, 900);
  }, 120);
}

function rdpDial(sessionId: string) {
  emitRdpState("connecting");
  if (rdpCertChallenge) {
    rdpCertGate = () => {
      rdpCertGate = null;
      rdpStartDesktop(sessionId);
    };
    // 一次性 challengeId + 120s fail-closed 超时（mock 偏差 2/3）：与真实
    // 一次性注册表 + CERTIFICATE_PROMPT_TIMEOUT 对齐，超时未决 = 拒绝。
    rdpCertChallengeId = `rdp-cert-visual-${Math.random().toString(36).slice(2, 8)}`;
    if (rdpCertTimeoutTimer) window.clearTimeout(rdpCertTimeoutTimer);
    rdpCertTimeoutTimer = window.setTimeout(() => {
      rdpCertTimeoutTimer = 0;
      if (rdpSessionId !== sessionId || !rdpCertGate) return;
      rdpCertGate = null;
      rdpCertChallengeId = "";
      emitRdpState("error", { errorKind: "certificate", error: "certificate rejected" });
    }, 120000);
    setTimeout(() => {
      if (rdpSessionId !== sessionId) return;
      for (const listener of eventListeners) listener({
        method: "connection/challenge",
        params: {
          challengeId: rdpCertChallengeId,
          kind: "rdp-certificate",
          sessionId,
          host: "rdp.demo.internal",
          port: 3389,
          fingerprint: "SHA256:9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08",
          knownHostStatus: "unknown",
        },
      });
    }, 80);
    return;
  }
  if (rdpErrKind === "authfail") {
    // 认证失败：永不自动重试，直接终态（文案统一 "RDP authentication failed"）。
    setTimeout(() => {
      if (rdpSessionId !== sessionId) return;
      emitRdpState("error", { errorKind: "authentication", error: "RDP authentication failed" });
    }, 400);
    return;
  }
  rdpStartDesktop(sessionId);
  if (rdpErrKind === "transport") {
    // 传输类失败：先跑一段桌面流，再走 reconnecting 退避梯子（1/2）→ 终态。
    setTimeout(() => {
      if (rdpSessionId !== sessionId) return;
      stopRdpFrames();
      emitRdpState("reconnecting", { attempt: 1, maxAttempts: 2 });
      setTimeout(() => {
        if (rdpSessionId !== sessionId) return;
        emitRdpState("reconnecting", { attempt: 2, maxAttempts: 2 });
        setTimeout(() => {
          if (rdpSessionId !== sessionId) return;
          emitRdpState("error", { errorKind: "transport", error: "connection reset by peer" });
        }, 1500);
      }, 1500);
    }, 2200);
  }
}

function closeRdpFixture() {
  stopRdpFrames();
  if (rdpCertTimeoutTimer) {
    window.clearTimeout(rdpCertTimeoutTimer);
    rdpCertTimeoutTimer = 0;
  }
  rdpCertChallengeId = "";
  rdpCertGate = null;
  rdpSessionId = "";
}

// ---- 内存 fixture 树：路径感知的 sftp/list 与写操作（无条件生效，无开关参数）----
interface MockNode {
  name: string;
  kind: "directory" | "file";
  size: number;
  modifiedAt: number;
  permissions: string;
  children?: MockNode[];
}

let mockStamp = 1786262400;
function nextMockStamp() {
  mockStamp += 3600;
  return mockStamp;
}
function mockDir(name: string, children: MockNode[] = []): MockNode {
  return { name, kind: "directory", size: 0, modifiedAt: nextMockStamp(), permissions: "0755", children };
}
function mockFile(name: string, size: number, permissions = "0644"): MockNode {
  return { name, kind: "file", size, modifiedAt: nextMockStamp(), permissions };
}

const mockTree: MockNode = mockDir("/", [
  mockDir("home", [
    mockDir("demo", [
      mockDir(".config"),
      mockDir("projects"),
      // 大目录夹具(issue #151):2000 个文件锁定虚拟滚动的窗口化行为——
      // 滚动到底可达、行高与 30px 常数一致、spacer 总高与真实内容一致。
      mockDir(
        "bigdir",
        Array.from({ length: 2000 }, (_, index) => mockFile(`file-${String(index + 1).padStart(4, "0")}.txt`, index * 137 + 11)),
      ),
      mockFile("deploy.sh", 2481, "0755"),
      mockFile("docker-compose.yml", 8192),
      mockFile("server.log", 741248),
      // 超长名称夹具：锁定 SFTP 文件列表/侧栏/预览标题在极端宽度下的省略号
      // 截断（回归：长名曾把行布局挤错位）。
      mockDir("a-very-long-directory-name-that-easily-overflows-narrow-side-panels"),
      mockFile("release-artifact-bundle-2026-09-15-final-signed-verification-report.pdf", 999_999),
    ]),
  ]),
  mockDir("etc", [mockFile("hosts", 221), mockDir("nginx", [mockFile("nginx.conf", 1264)])]),
  mockDir("tmp"),
  mockDir("var", [mockDir("log", [mockFile("syslog", 15432)])]),
  mockDir("root"),
]);

function normalizeMockPath(path: string): string {
  let value = (path || "/").trim() || "/";
  if (!value.startsWith("/")) value = `/${value}`;
  value = value.replace(/\/{2,}/g, "/");
  return value === "/" ? value : value.replace(/\/+$/, "");
}

function findMockNode(path: string): MockNode | null {
  const normalized = normalizeMockPath(path);
  if (normalized === "/") return mockTree;
  let node: MockNode = mockTree;
  for (const segment of normalized.slice(1).split("/")) {
    const next = node.children?.find((child) => child.name === segment);
    if (!next) return null;
    node = next;
  }
  return node;
}

function mockParentAndName(path: string): { parent: MockNode | null; name: string } {
  const normalized = normalizeMockPath(path);
  const index = normalized.lastIndexOf("/");
  const parentPath = index <= 0 ? "/" : normalized.slice(0, index);
  return { parent: findMockNode(parentPath), name: normalized.slice(index + 1) };
}

/** 段边界判定：path 就是 base 或位于其下（/a 覆盖 /a/b，不覆盖 /ab）。 */
function isMockPathAtOrUnder(path: string, base: string): boolean {
  if (path === base) return true;
  if (base === "/") return path.startsWith("/");
  return path.length > base.length && path.startsWith(base) && path[base.length] === "/";
}

function mockEntryOf(node: MockNode, parentPath: string) {
  return {
    name: node.name,
    uri: `sftp:${parentPath === "/" ? "" : parentPath}/${node.name}`,
    kind: node.kind,
    ...(node.kind === "file" ? { size: node.size } : {}),
    modifiedAt: node.modifiedAt,
    permissions: node.permissions,
  };
}

function mockList(path: string) {
  const parentPath = normalizeMockPath(path);
  const node = findMockNode(parentPath);
  if (!node || node.kind !== "directory") throw new Error(`sftp: no such directory: ${parentPath}`);
  return (node.children ?? [])
    .map((child) => mockEntryOf(child, parentPath))
    .sort((a, b) => (a.kind === b.kind ? a.name.localeCompare(b.name) : a.kind === "directory" ? -1 : 1));
}

function mockWriteEntry(path: string, node: MockNode): { success: true } {
  const { parent, name } = mockParentAndName(path);
  if (!parent || parent.kind !== "directory" || !name || parent.children?.some((child) => child.name === name)) {
    throw new Error(`sftp: cannot write ${normalizeMockPath(path)}`);
  }
  parent.children!.push(node);
  return { success: true };
}

const fixtureDownloads = new Map<string, { fileName: string; size: number; offset: number }>();
const fixtureUploadCount = { value: 0 };
// 可视化 mock 也需要具备真实的“清空后刷新为空”语义，否则历史工具栏
// 的刷新/清空按钮看起来没有效果。
let mockTransferHistoryCleared = false;
// 编辑器 sftp/write 落盘的内存副本（按路径）：sftp/read 优先回读，保证
// "保存 → 重开预览" 在可视化夹具里闭环（真实 sidecar 写远端文件）。
const mockFileContents = new Map<string, Uint8Array>();
// 全局快速命令（ssh/quickCommands/*）与批量发送（ssh/terminal/batchInput）的
// mock 状态：镜像 UI 侧的响应形状、上限与错误语义，防可视化夹具脱节。上限对齐
// 前端权威常量 lib/quickCommands.ts 的 200（legacy sidecar RPC 的 20 条上限已
// 不驱动 UI：工作台权威存储是宿主 pluginStore，sidecar 仅作一次性迁移种子）——
// mock 若继续按 20 拦，演示导入会比生产早 180 条失败。
const QUICK_COMMANDS_LIMIT = 200;
const quickCommandsState: { id: string; name: string; command: string; createdAt: number; updatedAt: number }[] = [];
const settingsState = { quickSudo: true, sudoUsePty: false, sudoPasswordSet: true, totpConfigured: false, authFlowMode: "password_then_otp", passwordPromptHint: "", totpPromptHint: "", agentTerminalMode: "off", rememberedCommands: [] as string[] };

// OTP 条目（otp/*）mock 状态：镜像 sidecar 的脱敏视图形状（hasSecret 不回传
// secret）与 bindings 映射（connectionId → entryId），防 OTP 面板在可视化
// 夹具里"保存假成功"。generate 不做真 RFC 6238，用密钥+时间窗的确定性伪码，
// 剩余秒数按 period 取模，让倒计时环真实走动。
interface MockOtpEntry {
  id: string;
  otpType: "totp" | "hotp";
  issuer: string;
  username: string;
  secret: string;
  algorithm: string;
  digits: number;
  period: number;
  counter: number | null;
  createdAt: number;
  updatedAt: number;
}
const otpEntriesState: MockOtpEntry[] = [];
const otpBindingsState: Record<string, string> = {};
let otpSeq = 0;
function fakeOtpCode(entry: MockOtpEntry): { code: string; remainingSeconds: number } {
  const nowSec = Math.floor(Date.now() / 1000);
  if (entry.otpType === "hotp") {
    entry.counter = (entry.counter ?? 0) + 1;
    const material = `${entry.secret}:${entry.counter}`;
    let h = 2166136261;
    for (let i = 0; i < material.length; i += 1) {
      h ^= material.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return { code: String((h >>> 0) % 10 ** entry.digits).padStart(entry.digits, "0"), remainingSeconds: 0 };
  }
  const step = Math.floor(nowSec / entry.period);
  const material = `${entry.secret}:${step}`;
  let h = 2166136261;
  for (let i = 0; i < material.length; i += 1) {
    h ^= material.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return { code: String((h >>> 0) % 10 ** entry.digits).padStart(entry.digits, "0"), remainingSeconds: entry.period - (nowSec % entry.period) };
}

// SFTP 书签（sftp/bookmarks/*）mock 状态：镜像 lib/sftpBookmarks.ts 的
// 校验形状（label/path 非空、返回完整 bookmark 记录），防"添加书签"在
// 夹具里报 invalid bookmark。
interface MockBookmark { id: string; label: string; path: string; createdAt: number; updatedAt: number }
const bookmarksState: MockBookmark[] = [];
let bookmarkSeq = 0;

// 关键词高亮规则（ssh/highlightRules/*）mock 状态：镜像 sidecar 存储
// （highlight-rules.json，0600）的响应形状/上限/默认值语义，并镜像后端
// 首次初始化播种的 22 条默认规则（highlight_rules::DEFAULT_RULE_SPECS：
// 严重度分色，长短语精确、词干兜底），防可视化夹具脱节。
const HIGHLIGHT_RULES_LIMIT = 30;
const HIGHLIGHT_PATTERN_MAX = 200;
const HIGHLIGHT_COLOR_RE = /^#[0-9a-fA-F]{6}$/;
const HIGHLIGHT_DEFAULT_SEEDS: Array<{ id: string; pattern: string; color: string; caseSensitive?: boolean; isRegex?: boolean }> = [
  { id: "default-error", pattern: "ERROR", color: "#ef4444" },
  { id: "default-fatal", pattern: "FATAL", color: "#ef4444" },
  { id: "default-permission-denied", pattern: "Permission denied", color: "#ef4444" },
  { id: "default-no-such-file", pattern: "No such file or directory", color: "#ef4444" },
  { id: "default-command-not-found", pattern: "command not found", color: "#ef4444" },
  { id: "default-connection-refused", pattern: "Connection refused", color: "#ef4444" },
  { id: "default-no-space-left", pattern: "No space left on device", color: "#ef4444" },
  { id: "default-failed-to", pattern: "Failed to", color: "#ef4444" },
  { id: "default-cannot", pattern: "cannot", color: "#ef4444" },
  { id: "default-exception", pattern: "Exception", color: "#ef4444" },
  { id: "default-traceback", pattern: "Traceback (most recent call last)", color: "#ef4444" },
  { id: "default-fail", pattern: "FAIL", color: "#f59e0b" },
  { id: "default-denied", pattern: "denied", color: "#f59e0b" },
  { id: "default-timed-out", pattern: "timed out", color: "#f59e0b" },
  { id: "default-warn", pattern: "WARN", color: "#facc15" },
  { id: "default-deprecated", pattern: "deprecated", color: "#facc15" },
  { id: "default-success", pattern: "SUCCESS", color: "#22c55e" },
  { id: "default-active-running", pattern: "active (running)", color: "#22c55e" },
  { id: "default-done", pattern: "done", color: "#22c55e" },
  { id: "default-check", pattern: "✓", color: "#22c55e" },
  { id: "default-passed", pattern: "PASSED", color: "#22c55e", caseSensitive: true },
  { id: "default-ipv4", pattern: "\\b\\d{1,3}\\.\\d{1,3}\\.\\d{1,3}\\.\\d{1,3}\\b", color: "#3b82f6", isRegex: true },
];
let highlightRuleSeq = 0;
let metricsRefreshTick = 0;
interface MockHighlightRule { id: string; pattern: string; isRegex: boolean; color: string; caseSensitive: boolean; enabled: boolean; createdAt: number; updatedAt: number }
const highlightRulesState: MockHighlightRule[] = HIGHLIGHT_DEFAULT_SEEDS.map(({ id, pattern, color, caseSensitive = false, isRegex = false }) => ({
  id, pattern, isRegex, color, caseSensitive, enabled: true, createdAt: 1786262400, updatedAt: 1786262400,
}));
const highlightRuleViews = () => [...highlightRulesState].sort((a, b) => a.createdAt - b.createdAt);

// MCP 设置（mcp/settings/get|set）新字段（IMPL_PLAN_NETCATTY_PARITY §1.3）：
// 权限档与连接作用域，镜像持久化 + 校验语义。
const mcpSettingsState = { execPermissionMode: "autonomous", connectionScope: [] as string[] };
// 插件级 UI 偏好（local/preferences/get|set）：镜像 sidecar preferences.json 的合并语义。
const localPrefsState = {
  downloadDir: "",
  downloadUseDefaultDir: true,
  downloadConflictPolicy: "rename",
  localShell: "",
  localShellIntegration: true,
  // 本地 Shell 启动目录/环境变量（镜像 sidecar preferences.json 白名单键；
  // env 存净化后的 [{name, value}]，与 sidecar sanitize_env_pair 边界一致）。
  localShellCwd: "",
  localShellEnv: [] as Array<{ name: string; value: string }>,
  auto_record: false,
  // M14-B 三键镜像（缺省与 sidecar 一致：深度 3 / 兼容关 / 编码 auto）。
  transfer_max_active: 3,
  sftp_compat_mode: false,
  sftp_name_encoding: "auto",
  // M16 连接级覆盖桶（值域 auto/latin-1，与 sidecar 白名单一致；空=全部跟随全局）。
  sftp_name_encoding_overrides: {} as Record<string, string>,
};
// 镜像并行批次 ssh/audit/list 的真实形状（AuditEntry：tsMs/tool/connectionId/
// gate/approval/outcome/exitCode/durationMs/mode/command/output/error，
// 0.4.77 起带 command/output 尾部）；末条保留计划 §1.1 旧形状（ts 秒 + kind +
// command）验证前端多形状容忍。
const AUDIT_FIXTURE: Array<Record<string, unknown>> = [
  { tsMs: 1786262400000, tool: "ssh_exec", connectionId: "Production SSH", gate: "pass", approval: "none", outcome: "ok", exitCode: 0, durationMs: 812, mode: "stdio", command: "df -h /data", output: "Filesystem Size Used Avail Capacity Mounted on\n/dev/vda1 98G 41G 52G 45% /data" },
  { tsMs: 1786262460000, tool: "ssh_exec_sudo", connectionId: "Production SSH", gate: "pass", approval: "prompt", outcome: "ok", exitCode: 0, durationMs: 2310, mode: "terminal", command: "systemctl restart nginx" },
  { tsMs: 1786262520000, tool: "ssh_exec", connectionId: "Production SSH", gate: "destructive-unconfirmed", approval: "none", outcome: "error", error: "destructive command requires confirmDestructive: true", durationMs: 3, mode: "stdio", command: "rm -rf /var/log/old" },
  { tsMs: 1786262580000, tool: "ssh_terminal_input", connectionId: "Production SSH", gate: "write-denied", approval: "none", outcome: "error", durationMs: 1, mode: "embedded" },
  { ts: 1786262640, kind: "agent.challenge", sessionId: "visual-session", command: "rm -rf /tmp/scratch", decision: "approved", risk: "elevated" },
];
let auditEntriesState: Array<Record<string, unknown>> = AUDIT_FIXTURE.map((entry) => ({ ...entry }));

// 录制回放 fixture：一条 ~24s 的输出事件流，供录制浮条与回放弹窗（进度条/
// 倍速/GIF 导出）走查。data 为直写 xterm 的原始文本（asciicast eventdata）。
const RECORDING_FIXTURE_EVENTS = [
  { time: 0, type: "o", data: "user@server:~$ ./deploy.sh --env=production\r\n" },
  { time: 1.2, type: "o", data: "[1/4] building image …\r\n" },
  { time: 4.5, type: "o", data: "[2/4] pushing registry.demo.internal/app:1.4.2\r\n" },
  { time: 9.8, type: "o", data: "[3/4] rolling update 3/3 replicas ✓\r\n" },
  { time: 15.4, type: "o", data: "[4/4] health check passed (200 OK)\r\n" },
  { time: 18.0, type: "o", data: "deploy finished SUCCESS in 17.6s\r\n" },
  { time: 23.5, type: "o", data: "user@server:~$ " },
];
const RECORDING_FIXTURE_SUMMARY = {
  recordingId: "visual-recording-1",
  sessionId: "visual-session",
  host: "server.demo.internal",
  startedAt: Date.now() - 3_600_000,
  durationSecs: 23.5,
  bytes: 4096,
};

// 模拟 VS Code 风格 shell-integration 周期（OSC 633），让 command-marker 条
// 在 open 与 reattach 两条启动路径下都有内容可渲染（P2-2）。
const OSC_633 = "\u001b]633;";
const BEL = "\u0007";
const shellIntegrationCycle = [
  `${OSC_633}P;Cwd=/home/demo${BEL}`,
  `${OSC_633}A${BEL}`,
  `${OSC_633}E;systemctl status nginx${BEL}`,
  "user@server:~$ systemctl status nginx\r\n",
  `${OSC_633}C${BEL}`,
  "● nginx.service - A high performance web server\r\n   Active: active (running)\r\n",
  `${OSC_633}D;0${BEL}`,
  // 默认高亮规则的演示输出：挂载即可见红（ERROR/No such file/command not
  // found）、黄（WARN）、琥珀（denied/timed out）、绿（SUCCESS/active running）、
  // 蓝（IPv4）五类着色。
  "user@server:~$ tail -n 3 /var/log/deploy.log\r\n",
  "2026-09-11 10:00:01 WARN disk usage 87%\r\n",
  "2026-09-11 10:00:04 ERROR Permission denied: /var/backup\r\n",
  "2026-09-11 10:00:09 deploy finished SUCCESS\r\n",
  "user@server:~$ cat /etc/nope; bash xyz\r\n",
  "cat: /etc/nope: No such file or directory\r\n",
  "bash: xyz: command not found\r\n",
  `${OSC_633}E;curl -m 3 http://10.0.0.12:8080/health${BEL}`,
  "user@server:~$ curl -m 3 http://10.0.0.12:8080/health\r\n",
  "curl: (28) Connection timed out\r\n",
  `${OSC_633}D;28${BEL}`,
  `${OSC_633}A${BEL}`,
  "user@server:~$ ",
].join("");
const terminalTranscript = `Welcome to DBX SSH/SFTP visual fixture\r\n${
  // ?nointegration=1：从回放中剥掉 OSC 633/133 集成帧——模拟堡垒机 koko 等
  // 非集成会话（bash/zsh 钩子打进去无效），供 issue #108 反馈二的裸 ↑ 正向
  // 证据门走查（无集成证据 → ↑ 恒透传远端，面板只能走热键）。
  fixtureParams.get("nointegration") === "1"
    ? shellIntegrationCycle.replace(/\u001b\](?:633|133);[^\u0007\u001b]*\u0007/g, "")
    : shellIntegrationCycle
}`;

// ?err=disconnect 注入入口：open 与 attach 完成后都调用一次；全局单发，
// 重连（再次 open/attach）后不再复发，与真实传输断开的单次语义一致。
function scheduleDisconnect() {
  if (!disconnectAfterMs || disconnectEmitted) return;
  disconnectEmitted = true;
  setTimeout(() => {
    for (const listener of eventListeners) listener({ method: "ssh/session/state", params: { sessionId: "visual-session", state: "disconnected" } });
  }, disconnectAfterMs);
}

// ?aifix=1 的逐键行缓冲（模块级：跨多次 sendBinary 调用累计当前输入行）。
let sshTypedLine = "";

const request: DbxPluginApi["request"] = async <T = unknown>(method: string, params?: unknown) => {
  if (method === "host.getContext") return context as T;
  // host.ai.openConversation（Warp AI 对齐批）：记录请求供 smoke 断言
  // （title/prompt/context 与真实宿主 createPluginAiConversation 同形入参）。
  if (method === "host.ai.openConversation") {
    aiConversations.push((params ?? {}) as Record<string, unknown>);
    return null as T;
  }
  // 直连生成 + 推荐位（Warp AI 对齐批跟进）：记录请求供 smoke 断言；生成
  // 回罐头「命令 + Why」两行，prompt 原样记录（断言 triage 提示位与脱敏）。
  if (method === "host.ai.listModels") {
    return [
      { configId: "mock-config", name: "Mock provider", model: "mock-fast-model", isDefault: true },
    ] as T;
  }
  if (method === "host.ai.generateText") {
    const input = (params ?? {}) as { prompt?: string };
    aiGenerations.push(input);
    // 按任务分流罐头（AI 体验改造 v2）：# 搜索 prompt 带「User request:」标记
    // → 回 ls -S；失败修复 prompt 带「Diagnose the failure」标记 → 回 df -h
    // （既有修复走查断言依赖）。两罐头同守「首行命令 + Why 行」输出契约。
    const prompt = typeof input.prompt === "string" ? input.prompt : "";
    const can = prompt.includes("User request:")
      ? "ls -S\nWhy: sorts by size, largest first."
      : "df -h /srv\nWhy: the deploy failed because the disk filled up; check free space first.";
    // 400ms 延迟：等待态提示（loading 条 + 输入冻结）在走查里可观测。
    return new Promise((resolve) => setTimeout(() => resolve(can), 400)) as unknown as T;
  }
  if (method === "host.ai.setRecommendations") {
    aiRecommendations.push((params ?? {}) as Record<string, unknown>);
    return null as T;
  }
  if (method === "host.ai.clearRecommendations") {
    aiRecommendationClears += 1;
    return null as T;
  }
  // host.listConnections（PR-A4 扩展点）：返回夹具连接（只读无密），供面板
  // connection-switching 与监控面板（dbType 过滤 + connected 字段探测）walkthrough;
  // on legacy host semantics unknown methods still resolve to null (caller degrades).
  if (method === "host.listConnections") {
    // 宿主 dispatch 返回裸数组（PluginConnectionSummary[]）——mock 必须与真机
    // wire 形状一致（早期误设 {connections} 包裹对象曾让真机列表恒空）。
    // ?tree=0 关闭 tree 分组叙事（回退自建分组/平铺走查）。
    const treeGroups = !fixtureParams.has("tree0");
    if (connsFixtureCount && !localOnlyContext && !quickFixture) return mockManyConnections(treeGroups) as T;
    return (localOnlyContext || quickFixture
      ? []
      : [{ id: "visual-connection", name: "Production SSH", dbType: "plugin", connected: true, isConnected: true, providerId: "io.dbx.ssh.connection", connectionType: "ssh", readOnly: !writable, username: "ops", host: "192.0.2.10", port: 22, ...(treeGroups ? { groupId: "tree-prod", groupName: "Production" } : {}) }]) as T;
  }
  return null as T;
};

// 端口映射面板的 fixture 态：内存数组 + 递增 id，start/stop 与真实 sidecar
// 语义一致（0 端口由 mock 随机挑一个、start 后广播 active 状态事件）。
const mockForwards: Array<Record<string, unknown>> = [];
let mockForwardSeq = 1;

// 监控面板 fixture（计划 §4-B6）：内存注册表 + 脚本式假计数器，语义逐条对齐
// Lane A 契约（计划 §1，serde camelCase）：start 幂等返回现状态；stop 后注册表
// 条目移除（status/snapshot 不再列出）；snapshot 对无任务连接不给条目；live 在
// 首帧前为 null；history 窗口外为 Gap（{t, gap:true}，iface 断档标记）；状态机
// connecting →(第 2 次快照)→ live。?mon=unsupported 走查降级叙事。样本由
// per-task 相位计数器推进（每次 snapshot +1），浏览器走查每轮轮询都能看到
// 曲线前移；数值用确定性正弦叠加（无 Math.random），快照可复现。
const mockMonitorTasks = new Map<string, { state: string; since: number; phase: number }>();
// 监控面板「互传」（sftp/relay/*）：内存任务表，list 每次推进 25%，便于 UI 走查。
interface MockRelayTask {
  taskId: string;
  kind: "file" | "dir";
  sourceConnectionId: string;
  targetConnectionId: string;
  sourcePath: string;
  targetDir: string;
  fileName: string;
  size: number;
  transferred: number;
  status: string;
  startedAt: number;
  files: number;
  dirs: number;
}
const mockRelayTasks = new Map<string, MockRelayTask>();
let mockRelaySeq = 0;
// B3 日志流夹具：streamId → 定时器（3 帧后 end；stop 提前清理）。
const mockDockerLogTimers = new Map<string, ReturnType<typeof setTimeout>[]>();
let mockDockerLogSeq = 0;
const mockDockerTerminalTimers = new Map<string, ReturnType<typeof setTimeout>[]>();
let mockDockerTerminalSeq = 0;
let mockDockerTerminalActive = "";
let mockDockerTerminalFrameSeq = 0;

function emitDockerTerminalFrame(terminalId: string, text: string) {
  mockDockerTerminalFrameSeq += 1;
  const event = {
    channel: `docker/terminal/out/${terminalId}`,
    data: terminalFrame(mockDockerTerminalFrameSeq, text),
  };
  for (const listener of binaryListeners) listener(event);
}

function emitDockerTerminalEvent(method: string, params: Record<string, unknown>) {
  for (const listener of eventListeners) listener({ method, params });
}
const monUnsupported = fixtureParams.get("mon") === "unsupported";
const MONITOR_POINTS_DEFAULT = 120; // Lane A SNAPSHOT_DEFAULT_POINTS（monitor.rs）。
const MONITOR_POINTS_MAX = 720; // Lane A FAST_RING_CAP：快照点数上限（12min @ 1s）。
const MONITOR_SAMPLE_INTERVAL_MS = 2000;
// 与 sidecar 单位约定一致（计划 §1）：内存 MB=1024²B、速率 KiB/s 一位小数、
// cpuPct 0..100 一位小数。
function mockMonitorSample(i: number, phase: number, t: number) {
  const w = (i + phase * 5) * 0.32;
  return {
    t,
    cpuPct: Math.round((30 + 22 * Math.sin(w) + 8 * Math.sin(w * 2.7)) * 10) / 10,
    memTotalMb: 2048,
    memUsedMb: Math.round((1180 + 140 * Math.sin(w * 0.6 + 1.3)) * 10) / 10,
    netRxKbps: Math.round(Math.max(0, 240 + 180 * Math.sin(w * 1.4 + 0.4)) * 10) / 10,
    netTxKbps: Math.round(Math.max(0, 90 + 60 * Math.sin(w * 1.1 + 2.1)) * 10) / 10,
    iface: "eth0",
  };
}
const mockMonitorDetails = {
  load1: 0.42,
  load5: 0.31,
  load15: 0.24,
  uptimeSec: 90061,
  disks: [
    { mount: "/", totalKb: 81_715_891, usedKb: 52_339_271 },
    { mount: "/data", totalKb: 409_600_000, usedKb: 122_880_000 },
  ],
  users: [{ user: "deploy", tty: "pts/0", from: "10.0.0.8" }],
};

const invoke: DbxPluginApi["invoke"] = async <T = unknown>(method: string, params?: unknown) => {
  let result: unknown;
  if (method === "ssh/session/open" && splitConnsFixtureCount && (params as { connectionId?: string } | undefined)?.connectionId !== "visual-connection") {
    return await mockSplitSessionOpen(params as { connectionId: string; requestedSessionId?: string; workbenchId?: string }, (sid, text, seq = 1) => {
      for (const listener of binaryListeners) listener({ channel: `ssh/terminal/out/${sid}`, data: terminalFrame(seq, text) });
    }) as T;
  }
  if (method === "ssh/session/open") {
    if (slowSessionOpenMs) await new Promise((resolve) => setTimeout(resolve, slowSessionOpenMs));
    if (failSessionOpen) throw new Error("SSH password authentication failed: password rejected by server");
    // ?auth=auto|autofail：先按 AUTO_AUTH_ORDER 发逐方式进度事件（真实
    // sidecar 在认证过程中发、响应前送达），autofail 再抛聚合错误终态。
    if (autoAuthActive) emitAutoAuthProgress(authFixture === "autofail");
    if (authFixture === "autofail") throw new Error(autoAuthFailureMessage([...AUTO_AUTH_BASE_ATTEMPTS, AUTO_AUTH_AGENT_FAILURE]));
    // A fresh session restarts sequence numbering at 1 (real sidecar
    // semantics): after an auto-reconnect the client resets its cursor to 0,
    // so continuing the global counter here would leave a permanent hole at
    // the old tail and spin the client's replay loop.
    sequence = 0;
    setTimeout(() => emitTerminal(bracketedPasteFixture ? `${terminalTranscript}\u001b[?2004h` : terminalTranscript), 30);
    scheduleDisconnect();
    result = { sessionId: "visual-session", connectionId: context.connectionId, workbenchId: context.workbenchId, connected: true, sequence: 0, chunkSize: 1048576, directoryTrackingSupported: true };
  } else if (method === "ssh/terminal/replay") result = { frameCount: 0, firstAvailableSequence: 1, tailSequence: sequence, complete: true };
  // 对齐真实 sidecar 的 connection/protocol：lifecycle 把非 SSH 连接的协议暂存，
  // 已登记的 SSH 连接也回 "ssh"（宿主先推 connection/connect 再建 webview），只有
  // 宿主尚未推送该连接时才是空串。?proto=pending 模拟最后那种迟到场景。
  else if (method === "connection/protocol") {
    const staged = protoFixture === "rdp" || protoFixture === "telnet" || protoFixture === "vnc" || protoFixture === "serial" ? protoFixture : "";
    result = { protocol: protoFixture === "pending" ? "" : staged || "ssh", note: protoFixture === "pending" ? "" : "Staging bastion — change window Tue 02:00" };
  }
  else if (method === "ssh/latency/probe") result = mockLatencyProbe(params, context.connectionId, failSessionOpen || freshSessionOpen);
  else if (method === "ssh/sessions/list") result = { sessions: failSessionOpen || freshSessionOpen ? [] : [{ sessionId: "visual-session", connectTimings: MOCK_CONNECT_TIMINGS, connectionId: context.connectionId, workbenchId: context.workbenchId, readOnly: !writable, connected: true, sudoKeepalive: true, createdAt: Math.floor(Date.now() / 1000), authMethod: authFixture === "auto" ? "auto" : "private-key", host: "server.demo.internal", port: 22, username: "demo" }, ...mockSplitSessionsList()] };
  else if (method === "ssh/session/attach") {
    const input = params as Record<string, unknown>;
    // 默认启动走 sessions/list → reattach；?slow=N 同样延迟 attach，否则
    // 连接中卡片在默认路径下一闪而过、无法视觉验证。
    if (slowSessionOpenMs) await new Promise((resolve) => setTimeout(resolve, slowSessionOpenMs));
    if (failSessionOpen) throw new Error("Connection is not active");
    // Mirror the real sidecar: the session already owned by this workbench is
    // reported with a complete replay. The transcript (Welcome + OSC 633
    // cycle) is pushed as live frames right after attach so the first paint
    // under the default reattach startup already shows shell-integration
    // content (P2-2), not a bare prompt.
    result = {
      sessionId: String(input.sessionId || "") || "visual-session",
      connectionId: context.connectionId,
      workbenchId: context.workbenchId,
      connected: true,
      sequence,
      chunkSize: 1048576,
      directoryTrackingSupported: true,
      replay: { complete: true, frameCount: 0, firstAvailableSequence: sequence + 1, tailSequence: sequence },
    };
    setTimeout(() => emitTerminal(bracketedPasteFixture ? `${terminalTranscript}\u001b[?2004h` : terminalTranscript), 30);
    scheduleDisconnect();
  }
  else if (method === "sftp/list" || method === "sudo/listDir") result = { entries: mockList(String((params as Record<string, unknown>)?.path || "/")) };
  else if (method === "sftp/home") result = { path: "/home/demo" };
  else if (method === "ssh/forward/list") result = { forwards: mockForwards };
  else if (method === "ssh/forward/interfaces") {
    result = {
      interfaces: [
        { name: "lo0", addr: "127.0.0.1", isLoopback: true },
        { name: "lo0", addr: "::1", isLoopback: true },
        { name: "en0", addr: "192.168.1.24", isLoopback: false },
        { name: "utun4", addr: "fd7a:115c:a1e0::3", isLoopback: false },
      ],
    };
  }
  else if (method === "ssh/forward/start") {
    const input = params as Record<string, unknown>;
    const listenPort = Number(input.listenPort || 0);
    const boundPort = listenPort > 0 ? listenPort : 30000 + Math.floor(Math.random() * 20000);
    const forward = {
      id: `mock-forward-${mockForwardSeq++}`,
      sessionId: String(input.sessionId || ""),
      connectionId: String(input.connectionId || context.connectionId),
      kind: input.kind === "remote" || input.kind === "dynamic" ? input.kind : "local",
      listenHost: String(input.listenHost || "127.0.0.1"),
      listenPort,
      boundPort,
      targetHost: String(input.targetHost || ""),
      targetPort: Number(input.targetPort || 0),
      state: "active",
      error: null,
      connectionsTotal: 0,
      connectionsActive: 0,
      bytesUp: 0,
      bytesDown: 0,
    };
    mockForwards.push(forward);
    setTimeout(() => {
      for (const listener of eventListeners) listener({ method: "ssh/forward/state", params: { id: forward.id, sessionId: forward.sessionId, connectionId: forward.connectionId, state: "active", error: null } });
    }, 20);
    result = { forward };
  }
  else if (method === "ssh/forward/stop") {
    const id = String((params as Record<string, unknown>)?.id || "");
    const index = mockForwards.findIndex((forward) => forward.id === id);
    if (index < 0) throw new Error("Port mapping was not found or already stopped");
    mockForwards.splice(index, 1);
    result = { success: true };
  }
  // —— Docker 面板夹具（P2-4 视觉走查）：镜像 sidecar docker 家族 payload
  // 形状。?docker=off 模拟「CLI 未安装」（available:false），?docker=sudo 模拟
  // found-but-denied（needsSudo:true）；默认返回容器表。cli 参数仅做白名单
  // 校验回显（真实端点归一在 sidecar），供引擎设置联动走查。
  else if (method === "docker/logs/stream/start") {
    // B3 日志流：返回能力位后按 3 帧 → end 的节奏推二进制帧，走查抽屉的
    // 跟随/结束态；stop 立即清定时器并补一条 stopped 终态。
    const input = params as Record<string, unknown>;
    const containerId = String(input.containerId || "");
    if (!/^[0-9a-f]{12,64}$/.test(containerId)) throw new Error(`Invalid containerId '${containerId}': expected 12-64 lowercase hex characters`);
    const streamId = typeof input.requestedStreamId === "string" && input.requestedStreamId ? input.requestedStreamId : `mock-log-${mockDockerLogSeq++}`;
    const channel = `docker/logs/out/${streamId}`;
    const lines = ["[mock] nginx ready on :80", "[mock] upstream 612ms (slow)", "[mock] GET /health 200"];
    const timers: ReturnType<typeof setTimeout>[] = [];
    lines.forEach((line, index) => {
      timers.push(setTimeout(() => {
        for (const listener of binaryListeners) listener({ channel, data: terminalFrame(index + 1, `${line}\n`) });
      }, 40 * (index + 1)));
    });
    timers.push(setTimeout(() => {
      mockDockerLogTimers.delete(streamId);
      for (const listener of eventListeners) listener({ method: "docker/logs/end", params: { streamId, reason: "exited", exitCode: 0 } });
    }, 40 * (lines.length + 1)));
    mockDockerLogTimers.set(streamId, timers);
    result = { streamId, containerId, tail: Math.min(2000, Math.max(10, Number(input.tail) || 200)), binaryInput: true, startedAt: Date.now() };
  }
  else if (method === "docker/logs/stream/stop") {
    const streamId = String((params as Record<string, unknown>)?.streamId || "");
    const timers = mockDockerLogTimers.get(streamId);
    if (timers) {
      timers.forEach((timer) => clearTimeout(timer));
      mockDockerLogTimers.delete(streamId);
      for (const listener of eventListeners) listener({ method: "docker/logs/end", params: { streamId, reason: "stopped" } });
    }
    result = { success: true };
  }
  else if (method === "docker/list") {
    const mode = fixtureParams.get("docker");
    if (mode === "off") result = { available: false, needsSudo: false, containers: [] };
    else if (mode === "sudo") result = { available: false, needsSudo: true, containers: [] };
    else {
      result = {
        available: true,
        needsSudo: false,
        containers: [
          { id: "d4a7c9f1e2b3a1c0d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0c1d2e3f4a5b6c7", name: "web-nginx", image: "nginx:1.27", state: "running", status: "Up 3 days", ports: "0.0.0.0:8080->80/tcp, :::8080->80/tcp", createdAt: "2026-09-25 08:15:04 +0000 UTC" },
          { id: "9f8e7d6c5b4a", name: "cache-redis", image: "redis:7-alpine", state: "running", status: "Up 26 hours", ports: "127.0.0.1:6379->6379/tcp", createdAt: "2026-09-27 09:30:00 +0000 UTC" },
          { id: "1a2b3c4d5e6f", name: "db-postgres", image: "postgres:16", state: "exited", status: "Exited (0) 2 hours ago", ports: "", createdAt: "2026-09-18 21:30:00 +0000 UTC" },
          { id: "0f1e2d3c4b5a", name: "worker-queue", image: "python:3.12-slim", state: "paused", status: "Up 5 days (Paused)", ports: "", createdAt: "2026-09-23 12:00:00 +0000 UTC" },
        ],
      };
    }
  }
  else if (method === "docker/logs") {
    const input = (params || {}) as Record<string, unknown>;
    const containerId = String(input.containerId || "");
    if (!/^[0-9a-f]{12,64}$/.test(containerId)) throw new Error(`Invalid containerId '${containerId}': expected 12-64 lowercase hex characters`);
    result = {
      logs: [
        "10:00:01 INFO  nginx ready — accept connections on :80",
        "10:00:04 WARN  upstream response slower than 500ms (612ms)",
        "10:00:09 INFO  GET /health 200 in 2ms",
        "10:00:12 ERROR upstream connect timeout after 3 tries",
      ].join("\n") + "\n",
      container: {
        id: `sha256:${containerId}`,
        name: "web-nginx",
        image: "nginx:1.27",
        status: "running",
        running: true,
        startedAt: "2026-09-25T08:15:04.2Z",
        health: "healthy",
        restartPolicy: "unless-stopped",
      },
    };
  }
  else if (method === "docker/action") {
    const input = (params || {}) as Record<string, unknown>;
    const containerId = String(input.containerId || "");
    if (!/^[0-9a-f]{12,64}$/.test(containerId)) throw new Error(`Invalid containerId '${containerId}': expected 12-64 lowercase hex characters`);
    const action = String(input.action || "");
    if (!["start", "stop", "restart", "pause", "unpause", "kill", "rm"].includes(action)) throw new Error(`Unsupported docker action '${action}'. Supported: start, stop, restart, pause, unpause, kill, rm`);
    if (fixtureParams.get("docker") === "off") throw new Error(`${action} failed: docker CLI not found`);
    result = { success: true, output: `${containerId}\n` };
  }
  else if (method === "docker/stats") {
    result = mockDockerStatsPayload((params || {}) as Record<string, unknown>, fixtureParams.get("docker"));
  }
  else if (method === "docker/create" || method === "docker/rename" || method === "docker/clone" || method === "docker/images/pull" || method === "docker/images/tag" || method === "docker/images/untag" || method === "docker/images/history" || method === "docker/images/push" || method === "docker/images/export") result = mockDockerContainerMutation(method, (params || {}) as Record<string, unknown>, fixtureParams.get("docker"));
  else if (method === "docker/resources/list" || method === "docker/resources/inspect" || method === "docker/resources/remove" || method === "docker/compose/list" || method === "docker/compose/action" || method === "docker/compose/up" || method === "docker/commit" || method === "docker/resources/create" || method === "docker/engine/info" || method === "docker/prune/preview" || method === "docker/prune/apply") result = mockDockerResources(method, (params || {}) as Record<string, unknown>, fixtureParams.get("docker"));
  else if (method === "docker/terminal/open") {
    // B5 容器终端：先返回 terminalId，再推 2 帧 → end（exited 0），走查
    // 终态与重试。输入通道在 end 前会回显，便于手动确认键入路径。
    const input = (params || {}) as Record<string, unknown>;
    const containerId = String(input.containerId || "");
    if (!/^[0-9a-f]{12,64}$/.test(containerId)) throw new Error(`Invalid containerId '${containerId}': expected 12-64 lowercase hex characters`);
    const terminalId = typeof input.requestedTerminalId === "string" && input.requestedTerminalId
      ? input.requestedTerminalId
      : `mock-term-${mockDockerTerminalSeq++}`;
    const cols = Math.max(2, Math.min(500, Number(input.cols) || 80));
    const rows = Math.max(2, Math.min(300, Number(input.rows) || 24));
    mockDockerTerminalActive = terminalId;
    mockDockerTerminalFrameSeq = 0;
    const timers: ReturnType<typeof setTimeout>[] = [];
    timers.push(setTimeout(() => emitDockerTerminalFrame(terminalId, `container ${containerId.slice(0, 12)} shell\r\n`), 120));
    timers.push(setTimeout(() => emitDockerTerminalFrame(terminalId, "$ "), 240));
    timers.push(setTimeout(() => {
      if (mockDockerTerminalActive !== terminalId) return;
      mockDockerTerminalActive = "";
      emitDockerTerminalEvent("docker/terminal/end", { terminalId, reason: "exited", exitCode: 0 });
      mockDockerTerminalTimers.delete(terminalId);
    }, 420));
    mockDockerTerminalTimers.set(terminalId, timers);
    result = {
      terminalId,
      containerId,
      shell: typeof input.shell === "string" ? input.shell : "auto",
      cols,
      rows,
      sequence: 2,
      replay: [],
    };
  }
  else if (method === "docker/terminal/close") {
    const terminalId = String((params as Record<string, unknown>)?.terminalId || "");
    for (const timer of mockDockerTerminalTimers.get(terminalId) ?? []) clearTimeout(timer);
    mockDockerTerminalTimers.delete(terminalId);
    if (mockDockerTerminalActive === terminalId) {
      mockDockerTerminalActive = "";
      emitDockerTerminalEvent("docker/terminal/end", { terminalId, reason: "closed" });
    }
    result = { success: true };
  }
  else if (method === "docker/terminal/resize") {
    result = { success: true };
  }
  else if (method === "docker/terminal/replay") {
    result = { frameCount: 0, firstAvailableSequence: 1, tailSequence: 0, complete: true };
  }
  else if (method === "docker/files/list") {
    result = mockDockerFilesListing((params || {}) as Record<string, unknown>);
  }
  else if (method === "docker/files/read" || method === "docker/files/download") result = method === "docker/files/download" ? mockDockerFileDownload((params || {}) as Record<string, unknown>) : mockDockerFileRead((params || {}) as Record<string, unknown>);
  else if (method === "docker/files/write") {
    const input = (params || {}) as Record<string, unknown>;
    const encoded = typeof input.dataBase64 === "string" ? input.dataBase64 : "";
    const padding = encoded.endsWith("==") ? 2 : encoded.endsWith("=") ? 1 : 0;
    const size = Math.max(0, Math.floor((encoded.length * 3) / 4) - padding);
    result = {
      path: String(input.path || ""),
      size,
      overwritten: input.overwrite === true,
    };
  }
  else if (method === "docker/files/delete") {
    const input = (params || {}) as Record<string, unknown>;
    result = { path: String(input.path || ""), removed: true };
  }
  else if (method === "sftp/createDirectory" || method === "sudo/mkdir") result = mockWriteEntry(String((params as Record<string, unknown>)?.path || ""), mockDir(String((params as Record<string, unknown>)?.path || "/").split("/").pop() || "folder"));
  else if (method === "sftp/touch") result = mockWriteEntry(String((params as Record<string, unknown>)?.path || ""), mockFile(String((params as Record<string, unknown>)?.path || "").split("/").pop() || "file.txt", 0));
  // 撞名探测（上传 auto-rename 策略）：mock 文件树不做重名裁决，恒按
  // "目标不存在"返回原名（后端同名响应形状：{name, conflict}）。
  else if (method === "sftp/rename-unique") {
    const input = params as Record<string, unknown>;
    result = { name: String(input.name || ""), conflict: false };
  }
  else if (method === "sftp/archive") {
    const input = params as Record<string, unknown>;
    const sources = Array.isArray(input.sourcePaths) ? (input.sourcePaths as string[]) : [];
    const total = sources.reduce((sum, source) => sum + (findMockNode(source)?.size || 1024), 0);
    result = mockWriteEntry(String(input.archivePath || ""), mockFile(String(input.archivePath || "").split("/").pop() || "archive.tar.gz", Math.max(total, 512)));
  }
  else if (method === "sftp/extract") {
    const input = params as Record<string, unknown>;
    const destination = String(input.destinationPath || "");
    mockWriteEntry(destination, mockDir(destination.split("/").pop() || "extracted", [mockFile("README", 64)]));
    // 后端同形：解包期间的心跳事件（按归档大小一次性报满）与结果形状。
    const total = Number(input.archiveSize) || 64;
    for (const listener of eventListeners) listener({ method: "sftp/extract/progress", params: { execId: String(input.execId || ""), phase: "extracting", doneBytes: total, totalBytes: total, progressKnown: true, elapsedMs: 0, mode: "staged" } });
    result = { success: true, mode: "staged", entries: 1, elapsedMs: 0 };
  }
  // 整包车道上传前的 tar 能力探测：mock 服务器恒支持、空间充足。
  else if (method === "sftp/extract/probe") {
    result = { supported: true, tar: true, selfTest: true, flavor: "gnu", gzip: true, progress: true, enoughSpace: true };
  }
  else if (method === "sftp/delete" || method === "sudo/remove" || method === "sudo/removeAll") {
    const { parent, name } = mockParentAndName(String((params as Record<string, unknown>)?.path || ""));
    const index = parent?.children?.findIndex((child) => child.name === name) ?? -1;
    if (!parent || index < 0) throw new Error(`sftp: no such file: ${name}`);
    parent.children!.splice(index, 1);
    result = { success: true };
  }
  // +23：批量删除单 RPC（sftp/deleteMany / sudo/removeMany，apolloqi123/dbx-plugin-remotex MIT）——
  // 逐路径摘除：建模逐项车道（缺失/异常进 failed；真实 UTF-8 快车道 rm -f 吸收缺项），
  // 与后端 { deleted, failed } 契约同形（单项失败不中断其余项）；祖先先删时后代视为已删。
  else if (method === "sftp/deleteMany" || method === "sudo/removeMany") {
    const input = (params || {}) as Record<string, unknown>;
    const requested = method === "sudo/removeMany"
      ? (Array.isArray(input.paths) ? (input.paths as unknown[]).map(String) : [])
      : (Array.isArray(input.items) ? (input.items as Array<Record<string, unknown>>).map((item) => String(item?.path || "")) : []);
    const collapsed = requested.filter((path, index) => !requested.some(
      (other, otherIndex) => otherIndex < index && isMockPathAtOrUnder(path, other),
    ));
    const deleted: string[] = [];
    const failed: Array<{ path: string; error: string }> = [];
    for (const path of collapsed) {
      const { parent, name } = mockParentAndName(path);
      const index = parent?.children?.findIndex((child) => child.name === name) ?? -1;
      if (!parent || index < 0) failed.push({ path, error: `sftp: no such file: ${name}` });
      else {
        parent.children!.splice(index, 1);
        deleted.push(path);
      }
    }
    result = { deleted, failed };
  }
  else if (method === "sftp/rename") {
    const input = params as Record<string, unknown>;
    const node = findMockNode(String(input.sourcePath || ""));
    if (!node) throw new Error(`sftp: no such file: ${input.sourcePath}`);
    const { parent: sourceParent, name: sourceName } = mockParentAndName(String(input.sourcePath || ""));
    const targetPath = normalizeMockPath(String(input.targetPath || ""));
    const { parent: targetParent, name: targetName } = mockParentAndName(targetPath);
    if (!sourceParent || !targetParent || targetParent.kind !== "directory" || !targetName) throw new Error(`sftp: cannot write ${targetPath}`);
    // 原子语义：先摘除目标位置同名节点（覆盖，对应前端 exists 预检确认），
    // 再摘源、改名、落位——撞名时源文件不再丢失（R3-P2-2 夹具缺陷收口）。
    const targetIndex = targetParent.children?.findIndex((child) => child.name === targetName && child !== node) ?? -1;
    if (targetIndex >= 0) targetParent.children!.splice(targetIndex, 1);
    const sourceIndex = sourceParent.children!.findIndex((child) => child.name === sourceName);
    sourceParent.children!.splice(sourceIndex, 1);
    node.name = targetName;
    targetParent.children!.push(node);
    result = { success: true };
  }
  else if (method === "sftp/exists") result = { exists: !!findMockNode(String((params as Record<string, unknown>)?.path || "")) };
  else if (method === "sftp/stat") {
    const node = findMockNode(String((params as Record<string, unknown>)?.path || ""));
    if (!node) throw new Error("sftp: no such file");
    result = { path: normalizeMockPath(String((params as Record<string, unknown>)?.path || "")), kind: node.kind, ...(node.kind === "file" ? { size: node.size } : {}), modifiedAt: node.modifiedAt, mode: node.permissions };
  }
  else if (method === "sftp/transfer/list") result = { tasks: [] };
  else if (method === "ssh/recording/list") result = { recordings: [RECORDING_FIXTURE_SUMMARY] };
  else if (method === "ssh/recording/get") {
    const input = (params || {}) as Record<string, unknown>;
    const offset = Math.max(0, Math.floor(Number(input.offset) || 0));
    const limit = Math.max(1, Math.floor(Number(input.limit) || 500));
    const events = RECORDING_FIXTURE_EVENTS.slice(offset, offset + limit);
    result = { events, total: RECORDING_FIXTURE_EVENTS.length, hasMore: offset + events.length < RECORDING_FIXTURE_EVENTS.length };
  }
  else if (method === "ssh/recording/search") {
    // M14：镜像真实契约——无持久索引、即时扫描；名称命中（host/recordingId
    // 包含查询词，大小写不敏感）或内容命中（展平文本包含查询词），回命中摘录。
    const query = String((params as Record<string, unknown>)?.query || "").trim().toLowerCase();
    const matches: Array<Record<string, unknown>> = [];
    if (query) {
      const summary = RECORDING_FIXTURE_SUMMARY;
      const nameMatch = summary.host.toLowerCase().includes(query) || summary.recordingId.toLowerCase().includes(query);
      const stripAnsi = (raw: string) => raw.replace(/\x1b\[[0-9;]*[A-Za-z]/g, "").trim();
      const hits = RECORDING_FIXTURE_EVENTS
        .filter((event) => stripAnsi(event.data).toLowerCase().includes(query))
        .slice(0, 5)
        .map((event) => ({ time: event.time, excerpt: stripAnsi(event.data) }));
      if (nameMatch || hits.length) matches.push({ ...summary, nameMatch, hits });
    }
    result = { recordings: matches };
  }
  else if (method === "ssh/recording/delete") result = { success: true };
  else if (method === "ssh/recording/clear") result = { success: true, deleted: 1 };
  else if (method === "ssh/recording/reveal") result = { success: true };
  else if (method === "local/recording/start") {
    // 本地终端录制（dock 本地终端录制按钮）：与 ssh/recording 同形；走查里
    // 点录制即走这里，回固定 recordingId 供 stop 配对。
    result = { recordingId: "visual-local-recording-1", recording: true };
  }
  else if (method === "local/recording/stop") {
    result = { ...RECORDING_FIXTURE_SUMMARY, host: "local", recordingId: "visual-local-recording-1" };
  }
  else if (method === "sftp/transfer/history") {
    // ?err=transferHistory 模拟历史查询失败，供面板 loadFailed+重试态走查。
    if (fixtureParams.get("err") === "transferHistory") throw new Error("sftp: transfer history unavailable");
    // 镜像真实 sidecar 契约（transfer-history.json 环形 200 + live 合并、
    // 新→旧排序、status 枚举无 queued、时间戳 Unix 毫秒、failed 带 error）。
    const input = (params || {}) as Record<string, unknown>;
    const limitRaw = Number(input.limit);
    const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? Math.min(200, Math.floor(limitRaw)) : 50;
    const now = Date.now();
    const entries: Array<Record<string, unknown>> = mockTransferHistoryCleared ? [] : [
      { taskId: "visual-hist-4", connectionId: context.connectionId, direction: "upload", fileName: "deploy.sh", size: 2481, transferred: 2481, status: "completed", startedAt: now - 400_000, finishedAt: now - 396_000 },
      { taskId: "visual-hist-3", connectionId: context.connectionId, direction: "download", fileName: "server.log", size: 741_248, transferred: 741_248, status: "completed", startedAt: now - 800_000, finishedAt: now - 790_000 },
      { taskId: "visual-hist-2", connectionId: context.connectionId, direction: "download", fileName: "core.dump", size: 268_435_456, transferred: 268_435_456, status: "failed", startedAt: now - 1_600_000, finishedAt: now - 1_590_000, error: "disk quota exceeded" },
      { taskId: "visual-hist-1", connectionId: context.connectionId, direction: "upload", fileName: "backup.tar.gz", size: 52_428_800, transferred: 0, status: "cancelled", startedAt: now - 3_200_000, finishedAt: now - 3_190_000 },
    ];
    result = { tasks: entries.slice(0, limit) };
  }
  else if (method === "sftp/transfer/history/clear") {
    mockTransferHistoryCleared = true;
    result = { success: true };
  }
  else if (method === "local/terminal/start") {
    localSessionId = `local-session-${Math.random().toString(36).slice(2, 8)}`;
    localSequence = 0;
    localExited = false;
    setTimeout(() => emitLocalTerminal(localPromptMarks("/Users/demo")), 40);
    result = {
      sessionId: localSessionId,
      // 真实 sidecar 回显实际 spawn 的 shell；夹具同样回显请求参数。
      shell: (params as { shell?: string } | undefined)?.shell || "/bin/zsh",
      shellIntegration: (params as { shellIntegration?: boolean } | undefined)?.shellIntegration !== false,
    };
  } else if (method === "local/terminal/resize") result = { success: true };
  else if (method === "local/terminal/replay") {
    result = { frameCount: 0, firstAvailableSequence: localSequence + 1, tailSequence: localSequence, complete: true };
  } else if (method === "local/session/close") {
    localSessionId = "";
    result = { success: true };
  } else if (method === "local/session/list") {
    result = {
      sessions: localSessionId && !localExited
        ? [{ sessionId: localSessionId, workbenchId: "mock-workbench", shell: "/bin/zsh", createdAt: 0 }]
        : [],
    };
  } else if (method === "local/shells/list") {
    result = {
      platform: "macos",
      shells: [
        { program: "/opt/homebrew/bin/fish", name: "Fish", isDefault: false, isUserShell: true },
        { program: "/bin/zsh", name: "Zsh", isDefault: true, isUserShell: false },
        { program: "/bin/bash", name: "Bash", isDefault: false, isUserShell: false },
        { program: "/bin/csh", name: "Csh", isDefault: false, isUserShell: false, injectable: false },
      ],
    };
  } else if (method === "local/capabilities") result = { canSaveLocal: false, downloadsDir: "" };
  else if (method === "local/save/start") result = { saveId: "mock-local-save-1" };
  else if (method === "local/save/chunk") { const p = (params ?? {}) as { dataBase64?: string; offset?: number }; const written = typeof p.dataBase64 === "string" ? atob(p.dataBase64).length : 0; result = { written, nextOffset: Number(p.offset ?? 0) + written }; }
  else if (method === "local/save/finish") result = { localPath: "/tmp/mock-download.bin", name: "mock-download.bin" };
  else if (method === "local/save/cancel") result = { cancelled: true };
  else if (method === "local/editors/list") {
    // 外部编辑器目录（编辑器映射增强）：mock 给一条可用的 VS Code 让
    // 「打开方式」子菜单在无 sidecar 的开发环境也有可见选项。
    result = {
      platform: "macos",
      editors: [
        { id: "vscode", name: "Visual Studio Code", available: false, launch: { kind: "openApp", appId: "Visual Studio Code" }, suggestedExtensions: [".txt", ".md", ".json"] },
        { id: "textedit", name: "TextEdit", available: true, launch: { kind: "openApp", appId: "TextEdit" }, suggestedExtensions: [".txt"] },
      ],
    };
  }
  else if (method === "local/open-with") result = { success: true };
  else if (method === "local/metrics") {
    // 本地指标（dock 本地终端系统信息带）：与 ssh/metrics 同形状，但反映
    // sidecar 宿主机本身——无 gpu/npu（SSH-only 语义）、无 osId/osPretty
    // （本地宿主无 os-release，optional 降级缺省）。
    metricsRefreshTick += 1;
    const localWave = (base: number, amplitude: number) => Math.max(0, Math.round(base + amplitude * Math.sin(metricsRefreshTick / 2)));
    result = {
      hostname: "macbook-local",
      kernel: "darwin 25.6.0",
      uptimeSeconds: 86_400 * 3 + 7_200,
      cpu: { cores: 10, percent: localWave(18, 12), load1: 1.8, load5: 2.1, load15: 2.0 },
      memory: { totalBytes: 17_179_869_184, availableBytes: 8_589_934_592, usedBytes: 8_589_934_592 },
      network: [
        { name: "en0", rxRate: localWave(90_000, 60_000), txRate: localWave(30_000, 20_000), rxTotal: 45_678_901_234, txTotal: 12_345_678_901 },
        { name: "lo0", rxRate: localWave(800, 500), txRate: localWave(800, 500), rxTotal: 9_876_543, txTotal: 9_876_543 },
      ],
    };
  }
  else if (method === "local/preferences/get") result = { ...localPrefsState };
  else if (method === "local/fs/drives") result = { drives: ["C:\\", "D:\\"] };
  else if (method === "local/fs/exists") result = { exists: false, path: "" };
  else if (method === "local/fs/browse") {
    // 目录选择器的假目录树：覆盖盘符页 → Downloads 的完整导航路径。
    const input = params as Record<string, unknown>;
    const p = typeof input.path === "string" && input.path.trim() ? input.path.trim() : "C:\\Users\\demo\\Downloads";
    const trees: Record<string, { parent: string | null; dirs: string[] }> = {
      "C:\\": { parent: null, dirs: ["Users", "Windows", "Temp"] },
      "D:\\": { parent: null, dirs: ["Downloads", "Work"] },
      "C:\\Users": { parent: "C:\\", dirs: ["demo"] },
      "C:\\Users\\demo": { parent: "C:\\Users", dirs: ["Downloads", "Documents"] },
      "C:\\Users\\demo\\Downloads": { parent: "C:\\Users\\demo", dirs: [] },
      "C:\\Users\\demo\\Documents": { parent: "C:\\Users\\demo", dirs: [] },
    };
    const node = trees[p];
    if (!node) throw new Error(`Cannot open '${p}': no such directory (mock)`);
    result = { path: p, parent: node.parent, entries: node.dirs.map((name) => ({ name, path: `${p.replace(/[\\/]+$/, "")}\\${name}`, is_dir: true })) };
  }
  else if (method === "local/preferences/set") {
    const input = params as Record<string, unknown>;
    if (typeof input.downloadDir === "string") localPrefsState.downloadDir = input.downloadDir.trim();
    if (typeof input.downloadUseDefaultDir === "boolean") localPrefsState.downloadUseDefaultDir = input.downloadUseDefaultDir;
    if (typeof input.downloadConflictPolicy === "string" && ["rename", "ask", "overwrite"].includes(input.downloadConflictPolicy)) localPrefsState.downloadConflictPolicy = input.downloadConflictPolicy;
    if (typeof input.auto_record === "boolean") localPrefsState.auto_record = input.auto_record;
    // 本地 Shell 偏好：cwd 字符串裁剪存储（空串=清除）；env 数组镜像 sidecar
    // 净化——空名/含 =/托管键/超限条目静默丢弃，≤32 对。
    if (typeof input.localShellCwd === "string") localPrefsState.localShellCwd = input.localShellCwd.trim();
    if (Array.isArray(input.localShellEnv)) {
      const managed = ["TERM", "COLORTERM", "TERM_PROGRAM"];
      const store: Array<{ name: string; value: string }> = [];
      for (const entry of input.localShellEnv) {
        if (store.length >= 32) break;
        if (typeof entry !== "object" || entry === null) continue;
        const record = entry as Record<string, unknown>;
        if (typeof record.name !== "string") continue;
        // 缺 value 视为空值保留（镜像 sidecar unwrap_or("")）。
        const value = typeof record.value === "string" ? record.value : "";
        const name = record.name.trim();
        if (!name || name.includes("=") || name.length > 128 || value.length > 4096) continue;
        if (managed.some((key) => key.toLowerCase() === name.toLowerCase())) continue;
        store.push({ name, value });
      }
      localPrefsState.localShellEnv = store;
    }
    if (input.transfer_max_active !== undefined) localPrefsState.transfer_max_active = Math.min(8, Math.max(1, Math.floor(Number(input.transfer_max_active) || 3)));
    if (typeof input.sftp_compat_mode === "boolean") localPrefsState.sftp_compat_mode = input.sftp_compat_mode;
    if (input.sftp_name_encoding === "auto" || input.sftp_name_encoding === "latin-1") localPrefsState.sftp_name_encoding = input.sftp_name_encoding;
    // M16 连接级覆盖：整表替换，镜像 sidecar 清洗（非对象忽略、非法值丢弃）。
    if (input.sftp_name_encoding_overrides && typeof input.sftp_name_encoding_overrides === "object" && !Array.isArray(input.sftp_name_encoding_overrides)) {
      const store: Record<string, string> = {};
      for (const [id, value] of Object.entries(input.sftp_name_encoding_overrides as Record<string, unknown>)) {
        if (id.trim().length === 0) continue;
        if (value === "auto" || value === "latin-1") store[id] = value;
      }
      localPrefsState.sftp_name_encoding_overrides = store;
    }
    result = { ...localPrefsState };
  }
  else if (method === "sftp/upload/start" || method === "sudo/upload/start") result = { taskId: `visual-upload-${++fixtureUploadCount.value}`, chunkSize: 1048576 };
  else if (method === "sftp/upload/finish" || method === "sudo/upload/finish") {
    // 镜像真实契约（issue #60）：finish 立即返回，推送在后台进行，终态经
    // progress 事件回传。mock 无真实推送，直接补发完成事件。sudo/upload 是
    // UploadSudo 车道（参数族同 remotePath，提交走 sudo mv），mock 同构。
    const taskId = String((params as Record<string, unknown>).taskId || "");
    result = { success: true, phase: "uploading" };
    queueMicrotask(() => {
      for (const listener of eventListeners) listener({ method: "sftp/transfer/progress", params: { taskId, direction: "upload", transferred: 0, size: 0, phase: "uploading", status: "completed" } });
    });
  }
  else if (method === "sftp/transfer/cancel" || method === "sftp/transfer/pause") result = { success: true };
  else if (method === "sftp/write" || method === "sudo/writeFile") {
    // 镜像真实契约：整文件覆写（sftp/write 用 remotePath、sudo/writeFile 用
    // path）。节点必须已存在，内容驻留内存供读回，树节点 size 同步更新。
    const input = params as Record<string, unknown>;
    const writePath = normalizeMockPath(String(input.remotePath || input.path || ""));
    const node = findMockNode(writePath);
    if (!node || node.kind !== "file") throw new Error(`sftp: no such file: ${writePath}`);
    const bytes = Uint8Array.from(atob(String(input.dataBase64 || "")), (value) => value.charCodeAt(0));
    mockFileContents.set(writePath, bytes);
    node.size = bytes.byteLength;
    result = { success: true };
  }
  else if (method === "sftp/copy" || method === "sftp/move") {
    // 镜像 sftp/copy | sftp/move 契约：`from`（单个或数组）逐项执行进 `toDir`、
    // 保留基名；overwrite:false 时目标已存在按项失败；逐项回报
    // { from, to, ok, error? }，任一失败 success=false。move 额外摘除源节点。
    const input = params as Record<string, unknown>;
    const sources = Array.isArray(input.from) ? input.from.map(String) : [String(input.from || "")];
    const toDir = normalizeMockPath(String(input.toDir || ""));
    const overwrite = input.overwrite === true;
    const targetDir = findMockNode(toDir);
    if (!targetDir || targetDir.kind !== "directory") throw new Error(`sftp: no such directory: ${toDir}`);
    const rows = sources.map((source) => {
      const fromPath = normalizeMockPath(source);
      const name = fromPath.split("/").pop() || "";
      const toPath = `${toDir === "/" ? "" : toDir}/${name}`;
      try {
        const node = findMockNode(fromPath);
        if (!node || !name) throw new Error(`sftp: no such file: ${fromPath}`);
        const targetNode = findMockNode(toPath);
        if (targetNode && targetNode !== node && !overwrite) throw new Error(`sftp: target exists: ${toPath}`);
        if (targetNode && targetNode !== node) {
          const { parent } = mockParentAndName(toPath);
          const targetIndex = parent?.children?.indexOf(targetNode) ?? -1;
          if (!parent || targetIndex < 0) throw new Error(`sftp: cannot write ${toPath}`);
          parent.children!.splice(targetIndex, 1);
        }
        if (method === "sftp/move") {
          if (fromPath !== toPath) {
            const { parent: sourceParent } = mockParentAndName(fromPath);
            const sourceIndex = sourceParent?.children?.indexOf(node) ?? -1;
            if (!sourceParent || sourceIndex < 0) throw new Error(`sftp: no such file: ${fromPath}`);
            sourceParent.children!.splice(sourceIndex, 1);
            node.name = name;
            targetDir.children!.push(node);
          }
        } else if (!targetNode || targetNode !== node) {
          const copy = structuredClone(node);
          copy.name = name;
          targetDir.children!.push(copy);
        }
        return { from: fromPath, to: toPath, ok: true };
      } catch (cause) {
        return { from: fromPath, to: toPath, ok: false, error: cause instanceof Error ? cause.message : String(cause) };
      }
    });
    result = { success: rows.every((row) => row.ok), results: rows };
  }
  else if (method === "sftp/read" || method === "sudo/readFile") {
    const readPath = normalizeMockPath(String((params as Record<string, unknown>)?.path || ""));
    const stored = mockFileContents.get(readPath);
    // 已存在的 0 字节文件（sftp/touch / New file 新建）必须回空内容：
    // 之前回退到演示脚本，造成"新建空文件 → 打开是 deploy.sh 内容"的假象。
    const node = findMockNode(readPath);
    const emptyFile = !!node && node.kind === "file" && node.size === 0 && !stored;
    result = stored
      ? { dataBase64: base64(stored), truncated: false }
      : emptyFile
        ? { dataBase64: "", truncated: false }
        : { dataBase64: base64(new TextEncoder().encode("#!/usr/bin/env bash\nset -euo pipefail\n\necho deploy\n")), truncated: false };
  }
  else if (method === "sftp/download/start") {
    const remotePath = normalizeMockPath(String((params as Record<string, unknown>)?.remotePath || "download.bin"));
    const node = findMockNode(remotePath);
    const taskId = `visual-download-${fixtureDownloads.size + 1}`;
    const fileName = node?.kind === "file" ? node.name : remotePath.split("/").pop() || "download.bin";
    const size = node?.kind === "file" ? node.size : 32;
    fixtureDownloads.set(taskId, { fileName, size, offset: 0 });
    for (const listener of eventListeners) listener({ method: "sftp/transfer/progress", params: { taskId, sessionId: "visual-session", direction: "download", fileName, transferred: 0, size, status: "queued" } });
    result = { taskId, fileName, size, chunkSize: 1048576 };
  } else if (method === "sftp/download/next") {
    const input = params as Record<string, unknown>;
    const taskId = String(input.taskId || "");
    const task = fixtureDownloads.get(taskId)!;
    const offset = Number(input.offset || 0);
    const length = Math.min(1048576, task.size - offset);
    const payload = new Uint8Array(8 + length);
    new DataView(payload.buffer).setBigUint64(0, BigInt(offset), false);
    for (const listener of binaryListeners) listener({ channel: `sftp/download/${taskId}`, data: payload });
    task.offset = offset + length;
    for (const listener of eventListeners) listener({ method: "sftp/transfer/progress", params: { taskId, sessionId: "visual-session", direction: "download", fileName: task.fileName, transferred: task.offset, size: task.size, status: "running" } });
    result = { length, eof: task.offset >= task.size };
  } else if (method === "sftp/download/finish") {
    const taskId = String((params as Record<string, unknown>)?.taskId || "");
    const task = fixtureDownloads.get(taskId)!;
    for (const listener of eventListeners) listener({ method: "sftp/transfer/progress", params: { taskId, sessionId: "visual-session", direction: "download", fileName: task.fileName, transferred: task.size, size: task.size, status: "completed" } });
    fixtureDownloads.delete(taskId);
    result = { success: true };
  } else if (method === "sudo/download/start") {
    // M14-C DownloadSudo mock：参数名 path（sudo 族），分块/finish 复用
    // fixtureDownloads，与 sftp/download/next、finish 完全同构。
    const remotePath = normalizeMockPath(String((params as Record<string, unknown>)?.path || "root.bin"));
    const node = findMockNode(remotePath);
    const taskId = `sudo-download-${fixtureDownloads.size + 1}`;
    const fileName = node?.kind === "file" ? node.name : remotePath.split("/").pop() || "root.bin";
    const size = node?.kind === "file" ? node.size : 32;
    fixtureDownloads.set(taskId, { fileName, size, offset: 0 });
    for (const listener of eventListeners) listener({ method: "sftp/transfer/progress", params: { taskId, sessionId: "visual-session", direction: "download", fileName, transferred: 0, size, status: "queued" } });
    result = { taskId, fileName, size, chunkSize: 1048576, sudo: true };
  } else if (method === "sudo/download/cancel") {
    const taskId = String((params as Record<string, unknown>)?.taskId || "");
    fixtureDownloads.delete(taskId);
    for (const listener of eventListeners) listener({ method: "sftp/transfer/progress", params: { taskId, sessionId: "visual-session", direction: "download", transferred: 0, size: 0, status: "cancelled" } });
    result = { success: true };
  } else if (method === "ssh/exec") {
    const input = params as Record<string, unknown>;
    const command = String(input.command || "");
    const sudo = input.sudo === true;
    // 历史面板的远端历史导入(连接后后台拉取):返回 fixture 历史存量,
    // 让 ↑ 面板演示出「shell history 合并 + 本会话采集」的混合内容;条数
    // 超过一屏,顺带验证列表内部滚动。
    if (command.includes("HISTFILE") && command.includes("tail -n")) {
      const fixture: string[] = [];
      for (let i = 1; i <= 28; i += 1) fixture.push(`deploy step ${i} -- systemctl restart app-${i}`);
      fixture.push(": 1700000000:0;vim /etc/nginx/nginx.conf", "kubectl --context prod get nodes");
      result = { success: true, exitCode: 0, output: fixture.join("\n") };
      return result as T;
    }
    await new Promise((resolve) => setTimeout(resolve, 1500));
    if (!sudo && !command.includes("sudo")) {
      // ANSI colour codes exercise the control-sequence sanitization in the dialog.
      result = { success: true, output: `\u001b[32muid=1000(demo) gid=1000(demo)\u001b[0m\n$ ${command}`, exitCode: 0 };
    } else {
      setTimeout(() => emitTerminal("user@server:~$ sudo -S systemctl status nginx\r\n[sudo] password for user: \r\n● nginx.service - A high performance web server\r\n   Active: active (running)\r\n"), 30);
      result = { success: true, output: "● nginx.service - A high performance web server\n   Loaded: loaded (/lib/systemd/system/nginx.service; enabled)\n   Active: active (running) since Mon 2026-08-24 09:12:31 UTC; 3 days ago", exitCode: 0 };
    }
  }
  else if (method === "ssh/metrics/history") {
    const samples = Array.from({ length: 24 }, (_, index) => ({
      cpuPercent: 12 + Math.round(18 * (0.5 + 0.5 * Math.sin(index * 0.8)) + (index === 15 ? 28 : 0)),
      memoryPercent: 32 + Math.round(22 * index / 23),
      rxRate: 8_000 + Math.round(52_000 * (0.5 + 0.5 * Math.sin(index * 0.65)) + (index === 11 || index === 19 ? 45_000 : 0)),
      txRate: 4_000 + Math.round(16_000 * (0.5 + 0.5 * Math.cos(index * 0.7))),
    }));
    result = { samples };
  }
  else if (method === "ssh/metrics") {
    // ?err=metrics 模拟采集失败：dock 面板信息带走降级占位（CPU/MEM –%、
    // tooltip 携带原因），验证「失败可见」分支而非静默消失。
    if (fixtureParams.get("err") === "metrics") throw new Error("metrics collection failed: exec channel unavailable");
    const totalBytes = 16_573_006_848;
    const availableBytes = 11_012_874_240;
    // 网络速率随刷新次数变化（正弦扰动），让 sparkline 曲线肉眼可见地滚动；
    // processes/osId 镜像 §1.5 与既有扩展字段，供 B2 视觉验证。
    metricsRefreshTick += 1;
    const wave = (base: number, amplitude: number) => Math.max(0, Math.round(base + amplitude * Math.sin(metricsRefreshTick / 2)));
    result = {
      hostname: "web-01.demo.internal",
      kernel: "6.1.0-18-amd64",
      uptimeSeconds: 1_234_567,
      osId: "ubuntu",
      osPretty: "Ubuntu 22.04.5 LTS",
      cpu: { cores: 8, percent: 23.4, corePercents: [14, 23, 18, 11, 8, 15, 12, 9], load1: 0.42, load5: 0.51, load15: 0.48 },
      memory: { totalBytes, availableBytes, usedBytes: totalBytes - availableBytes, swapTotalBytes: 2_147_483_648, swapUsedBytes: 0 },
      disks: [
        { filesystem: "/dev/sda1", mount: "/", totalBytes: 52_723_200_512, usedBytes: 24_023_981_056, availableBytes: 26_005_927_936, percentUsed: 48 },
        // /data 固定给 87%（>=85 警戒阈值），让 disk-warn 红色进度条始终可被视觉验证。
        { filesystem: "/dev/sdb1", mount: "/data", totalBytes: 105_550_471_168, usedBytes: 91_828_909_916, availableBytes: 13_721_561_252, percentUsed: 87 },
        { filesystem: "tmpfs", mount: "/dev/shm", totalBytes: 8_146_615_296, usedBytes: 0, availableBytes: 8_146_615_296, percentUsed: 0 },
        // 超长挂载点夹具：锁定 disk-row 第一列的省略号截断（回归：长路径曾
        // 外溢压住进度条与数值列，metrics 面板错位严重）。
        { filesystem: "/dev/mapper/vg--main-very--long--logical--volume", mount: "/mnt/data/services/postgres/bind-mounts/very/long/path", totalBytes: 211_100_942_336, usedBytes: 12_000_000_000, availableBytes: 199_100_942_336, percentUsed: 6 },
      ],
      network: [
        { name: "eth0", rxRate: wave(48_000, 40_000), txRate: wave(12_000, 9_000), rxTotal: 123_456_789_012, txTotal: 9_876_543_210 },
        { name: "lo", rxRate: wave(1_200, 800), txRate: wave(1_200, 800), rxTotal: 5_555_555, txTotal: 5_555_555 },
        // 超长网卡名夹具：同上，锁定 disk-row 截断。
        { name: "br-0f17c3a9d2e4-docker-custom-network", rxRate: wave(2_400, 1_800), txRate: wave(1_800, 1_200), rxTotal: 12_345_678, txTotal: 8_765_432 },
        { name: "docker0", rxRate: 0, txRate: 0, rxTotal: 0, txTotal: 0 },
        { name: "veth-idle", rxRate: 0, txRate: 0, rxTotal: 0, txTotal: 0 },
      ],
      processes: [
        { pid: 1, user: "root", cpuPercent: 0.1, memPercent: 0.4, command: "systemd" },
        { pid: 812, user: "www-data", cpuPercent: 12.6, memPercent: 3.1, command: "nginx: worker process" },
        { pid: 1042, user: "demo", cpuPercent: 2.4, memPercent: 1.2, command: "htop" },
      ],
      // GPU / Ascend NPU 视觉夹具（IMPL_PLAN Task P1-4）：字段与 metrics_gpu.rs
      // 的 JSON 输出一致，供监控卡片渲染、警戒色与空进程态可被视觉验证。
      gpu: {
        available: true,
        gpus: [
          {
            index: 0, uuid: "GPU-7f3a2c11-9b04-e8d2-aa51-6c0f5b19d301", name: "NVIDIA A100-SXM4-40GB",
            driver: "550.54.15", temperature: 67, utilization: 93, memUtil: 81,
            totalMem: 42_949_672_960, usedMem: 35_433_601_024, freeMem: 7_516_071_936,
            powerDraw: 298, powerLimit: 400, fan: 62, pstate: "P0",
            processes: [
              { uuid: "GPU-7f3a2c11-9b04-e8d2-aa51-6c0f5b19d301", pid: 2211, mem: 31_221_622_784, name: "python train_llm.py" },
              { uuid: "GPU-7f3a2c11-9b04-e8d2-aa51-6c0f5b19d301", pid: 2212, mem: 3_921_678_336, name: "python eval.py" },
            ],
          },
          {
            index: 1, uuid: "GPU-7f3a2c11-9b04-e8d2-aa51-6c0f5b19d302", name: "NVIDIA A100-SXM4-40GB",
            driver: "550.54.15", temperature: 41, utilization: 0, memUtil: 0,
            totalMem: 42_949_672_960, usedMem: 1_073_741_824, freeMem: 41_875_931_136,
            powerDraw: 68, powerLimit: 400, fan: 22, pstate: "P8",
            processes: [],
          },
        ],
      },
      npu: {
        available: true,
        cann: "8.0.RC3.beta1",
        devices: [
          {
            deviceKey: "ascend:0:0", npuIndex: 0, chipId: 0, name: "910B4", health: "OK",
            power: 212.4, temperature: 58, aicore: 76, memoryLabel: "hbm",
            usedMem: 22_158_430_208, totalMem: 31_675_758_592,
            processes: [{ pid: 3310, name: "mindspore-train", npuIndex: 0, mem: 21_474_836_480 }],
          },
          {
            deviceKey: "ascend:1:0", npuIndex: 1, chipId: 0, name: "310P3", health: "OK",
            power: 45.1, temperature: 39, aicore: 0, memoryLabel: "memory",
            usedMem: 1_073_741_824, totalMem: 16_856_718_131,
            processes: [],
          },
        ],
      },
    };
  }
  else if (method === "ssh/processes/list") {
    // 进程管理表 mock（M13-B）：与 ssh/metrics 的 top-8 行同源，补齐管理表
    // 全字段，并镜像后端 best-effort 的 fdCount / listenPorts 两列——
    // pid 812 展示双端口（可视觉验证排序/去重），pid 1042 两列留空展示占位符。
    result = {
      processes: [
        { pid: 1, ppid: 0, user: "root", cpuPercent: 0.1, memPercent: 0.4, etime: "30-04:12:33", state: "S", command: "/sbin/init splash", fdCount: 148, listenPorts: [] },
        { pid: 812, ppid: 811, user: "www-data", cpuPercent: 12.6, memPercent: 3.1, etime: "12-21:05:09", state: "S", command: "nginx: worker process", fdCount: 64, listenPorts: [80, 443] },
        { pid: 1042, ppid: 1040, user: "demo", cpuPercent: 2.4, memPercent: 1.2, etime: "01:23", state: "R", command: "htop", fdCount: null, listenPorts: [] },
        { pid: 2211, ppid: 2209, user: "demo", cpuPercent: 1.8, memPercent: 8.6, etime: "3-02:44:51", state: "S", command: "python train_llm.py --epochs 8", fdCount: 32, listenPorts: [6006, 29500, 29501, 29502, 29503] },
      ],
    };
  }
  else if (method === "ssh/processes/kill") {
    // 只记录信号目标，模拟成功路径（不真正改表，刷新仍返回同一份 mock）。
    result = {};
  }
  else if (method === "sftp/diskUsage") {
    result = { filesystem: "/dev/sda1", mount: "/", totalBytes: 52_723_200_512, usedBytes: 24_023_981_056, availableBytes: 26_005_927_936, percentUsed: 48 };
  }
  else if (method === "sftp/chmod" || method === "sudo/chmod") {
    const input = params as Record<string, unknown>;
    const node = findMockNode(String(input.path || ""));
    if (node) node.permissions = String(input.mode || node.permissions);
    result = { success: true };
  }
  else if (method === "ssh/settings/get") {
    const base = { quickSudo: true, sudoUsePty: false, sudoPasswordSet: true, totpConfigured: false, authFlowMode: "password_then_otp", passwordPromptHint: "", totpPromptHint: "", agentTerminalMode: settingsState.agentTerminalMode, rememberedCommands: [...settingsState.rememberedCommands] };
    // revealSecrets: true 时镜像真实桥的回显形状（mock 不存原值，回空串）。
    result = (params as Record<string, unknown>).revealSecrets === true
      ? { ...base, sudoPassword: "", totpSecret: "" }
      : base;
  }
  else if (method === "ssh/settings/set") {
    const input = params as Record<string, unknown>;
    settingsState.quickSudo = typeof input.quickSudo === "boolean" ? input.quickSudo : settingsState.quickSudo;
    settingsState.authFlowMode = typeof input.authFlowMode === "string" ? input.authFlowMode : settingsState.authFlowMode;
    settingsState.passwordPromptHint = typeof input.passwordPromptHint === "string" ? input.passwordPromptHint : settingsState.passwordPromptHint;
    settingsState.totpPromptHint = typeof input.totpPromptHint === "string" ? input.totpPromptHint : settingsState.totpPromptHint;
    settingsState.sudoPasswordSet = typeof input.sudoPassword === "string" ? input.sudoPassword.length > 0 : settingsState.sudoPasswordSet;
    settingsState.totpConfigured = typeof input.totpSecret === "string" ? input.totpSecret.trim().length > 0 : settingsState.totpConfigured;
    if (typeof input.agentTerminalMode === "string") settingsState.agentTerminalMode = input.agentTerminalMode;
    if (Array.isArray(input.rememberedCommands)) {
      settingsState.rememberedCommands = (input.rememberedCommands as unknown[])
        .map((line) => String(line).trim()).filter((line) => line.length > 0).slice(0, 50);
    }
    result = { ...settingsState };
  }
  else if (method === "ssh/quickCommands/list") result = { commands: quickCommandsState };
  else if (method === "ssh/quickCommands/save") {
    const input = params as Record<string, unknown>;
    const command = String(input.command || "").trim();
    if (!command) throw new Error("Missing command");
    if (command.length > 500) throw new Error("Quick command is limited to 500 characters");
    const name = (String(input.name || "").trim() || command.slice(0, 60)).slice(0, 60);
    const id = String(input.id || "").trim();
    const now = Math.floor(Date.now() / 1000);
    const existing = quickCommandsState.findIndex((entry) => entry.id === id);
    if (existing >= 0) {
      quickCommandsState[existing] = { ...quickCommandsState[existing], name, command, updatedAt: now };
      result = { quickCommand: quickCommandsState[existing], created: false, commands: [...quickCommandsState] };
    } else {
      if (quickCommandsState.length >= QUICK_COMMANDS_LIMIT) throw new Error(`At most ${QUICK_COMMANDS_LIMIT} quick commands are supported`);
      const entry = { id: `mock-qc-${quickCommandsState.length + 1}-${now}`, name, command, createdAt: now, updatedAt: now };
      quickCommandsState.push(entry);
      result = { quickCommand: entry, created: true, commands: [...quickCommandsState] };
    }
  }
  else if (method === "ssh/quickCommands/delete") {
    const id = String((params as Record<string, unknown>)?.id || "");
    const index = quickCommandsState.findIndex((entry) => entry.id === id);
    if (index >= 0) quickCommandsState.splice(index, 1);
    result = { removed: index >= 0, commands: [...quickCommandsState] };
  }
  else if (method === "ssh/highlightRules/list") result = { rules: highlightRuleViews() };
  else if (method === "ssh/highlightRules/save") {
    const input = params as Record<string, unknown>;
    const pattern = String(input.pattern || "").trim();
    if (!pattern) throw new Error("Missing pattern");
    if (pattern.length > HIGHLIGHT_PATTERN_MAX) throw new Error(`Pattern is limited to ${HIGHLIGHT_PATTERN_MAX} characters`);
    const color = typeof input.color === "string" && HIGHLIGHT_COLOR_RE.test(input.color) ? input.color : "#f59e0b";
    const id = String(input.id || "").trim();
    const now = Math.floor(Date.now() / 1000);
    const existing = highlightRulesState.findIndex((entry) => entry.id === id);
    if (existing >= 0) {
      highlightRulesState[existing] = {
        ...highlightRulesState[existing],
        pattern,
        isRegex: input.isRegex === true,
        color,
        caseSensitive: input.caseSensitive === true,
        enabled: input.enabled !== false,
        updatedAt: now,
      };
      result = { rule: highlightRulesState[existing], created: false, rules: highlightRuleViews() };
    } else {
      if (highlightRulesState.length >= HIGHLIGHT_RULES_LIMIT) throw new Error(`At most ${HIGHLIGHT_RULES_LIMIT} highlight rules are supported`);
      const entry: MockHighlightRule = {
        id: `mock-hr-${++highlightRuleSeq}-${now}`,
        pattern,
        isRegex: input.isRegex === true,
        color,
        caseSensitive: input.caseSensitive === true,
        enabled: input.enabled !== false,
        createdAt: now,
        updatedAt: now,
      };
      highlightRulesState.push(entry);
      result = { rule: entry, created: true, rules: highlightRuleViews() };
    }
  }
  else if (method === "ssh/highlightRules/delete") {
    const id = String((params as Record<string, unknown>)?.id || "");
    const index = highlightRulesState.findIndex((entry) => entry.id === id);
    if (index >= 0) highlightRulesState.splice(index, 1);
    // 未知 id 不报错（幂等），镜像真实 sidecar 的 removed:false 语义。
    result = { removed: index >= 0, rules: highlightRuleViews() };
  }
  else if (method === "ssh/audit/list") {
    // 镜像并行批次契约：limit ∈ [1,500] 缺省 100；行序保持文件序（旧→新）取
    // 最新 limit 条；`kind` 参数后端不识别（过滤由前端客户端做）。
    const input = (params || {}) as Record<string, unknown>;
    const limitRaw = Number(input.limit);
    const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? Math.min(500, Math.floor(limitRaw)) : 100;
    const truncated = auditEntriesState.length > limit;
    result = { entries: auditEntriesState.slice(-limit), truncated };
  }
  else if (method === "ssh/audit/clear") {
    auditEntriesState = [];
    result = { cleared: true };
  }
  else if (method === "ssh/alert/triage") {
    // 镜像真实 sidecar 契约形状（normalized/category/suggestions + purposeKey），
    // 简化分类：关键词命中哪个组回哪组，兜底 generic；命令清单为只读诊断面。
    const payload = String((params as Record<string, unknown>)?.payload || "").trim();
    let parsed: Record<string, unknown> = {};
    try { parsed = JSON.parse(payload) as Record<string, unknown>; } catch { /* 纯文本回退 */ }
    const text = [parsed.title, parsed.message, payload].filter(Boolean).join(" ").toLowerCase();
    const category =
      text.includes("oom") || text.includes("out of memory") ? "oom" :
      text.includes("inode") ? "inode" :
      text.includes("cpu") || text.includes("负载") ? "cpu" :
      text.includes("memory") || text.includes("内存") ? "memory" :
      text.includes("disk") || text.includes("磁盘") || text.includes("空间") ? "disk" :
      text.includes("network") || text.includes("丢包") ? "network" :
      text.includes("service") || text.includes("systemd") ? "service" : "generic";
    const severityRaw = String(parsed.severity || "unknown").toLowerCase();
    // severity/source 均小写化，镜像后端 normalize（alert_triage::normalize）。
    result = {
      normalized: {
        alertId: String(parsed.alertId || ""),
        title: String(parsed.title || ""),
        message: String(parsed.message || payload),
        severity: severityRaw,
        source: String(parsed.source || "").toLowerCase(),
        dataJson: parsed.data && typeof parsed.data === "object" ? JSON.stringify(parsed.data, null, 2) : "",
      },
      category,
      suggestions: category === "disk"
        ? [{ command: "df -h", purposeKey: "diskUsage" }, { command: "du -x -d 1 / | sort -rh | head -15", purposeKey: "diskDu" }]
        : [{ command: "uptime", purposeKey: "loadSnapshot" }, { command: "free -m", purposeKey: "memFree" }, { command: "df -h", purposeKey: "diskUsage" }],
    };
  }
  else if (method === "ssh/terminal/batchInput") {
    const input = params as Record<string, unknown>;
    const sessionIds = Array.isArray(input.sessionIds) ? (input.sessionIds as string[]) : [];
    const command = String(input.command || "");
    const results = sessionIds.map((sessionId) =>
      sessionId === "visual-session"
        ? { sessionId, success: true }
        : { sessionId, success: false, error: "SSH session was not found" });
    if (results.some((row) => row.success)) {
      setTimeout(() => emitTerminal(`$ ${command}\r\nuser@server:~$ `), 30);
    }
    result = { results, sent: results.filter((row) => row.success).length, failed: results.filter((row) => !row.success).length };
  }
  else if (method === "ssh/exec/cancel") result = { success: true }; else if (method === "ssh/auto-sudo/decide") result = { success: true, matched: true };
  else if (method === "sudo/profiles/list") result = { profiles: [] };
  else if (method === "sudo/profiles/reveal") result = { profile: {} };
  else if (method === "sudo/profiles/save" || method === "sudo/profiles/delete") result = { success: true };
  else if (method === "ssh/knownHosts/list") result = { entries: [] };
  else if (method === "keys/discover") result = { keys: [] };
  else if (method === "mcp/settings/get") result = { maxReadBytes: 8 * 1024 * 1024, maxUploadBytes: 64 * 1024 * 1024, maxDownloadBytes: 256 * 1024 * 1024, execPermissionMode: mcpSettingsState.execPermissionMode, connectionScope: [...mcpSettingsState.connectionScope] };
  else if (method === "mcp/settings/set") {
    const input = (params || {}) as Record<string, unknown>;
    if (typeof input.execPermissionMode === "string") {
      if (input.execPermissionMode !== "autonomous" && input.execPermissionMode !== "confirm") throw new Error("Invalid execPermissionMode: expected autonomous or confirm");
      mcpSettingsState.execPermissionMode = input.execPermissionMode;
    }
    if (Array.isArray(input.connectionScope)) {
      mcpSettingsState.connectionScope = input.connectionScope
        .map((entry) => String(entry).trim())
        .filter((entry) => entry.length > 0)
        .slice(0, 20);
    }
    result = { maxReadBytes: 8 * 1024 * 1024, maxUploadBytes: 64 * 1024 * 1024, maxDownloadBytes: 256 * 1024 * 1024, execPermissionMode: mcpSettingsState.execPermissionMode, connectionScope: [...mcpSettingsState.connectionScope] };
  }
  else if (method === "rdp/start") {
    const input = params as Record<string, unknown>;
    // mock 偏差 1 对齐：与真实 sidecar 同款参数校验（rdp_session.rs
    // validate：host/username 非空、port 1..65535、桌面尺寸门限、policy 白名单）。
    const host = String(input.host ?? "").trim();
    if (!host) throw new Error("rdp/start: host is required");
    if (!String(input.username ?? "").trim()) throw new Error("rdp/start: username is required");
    const port = Number(input.port) || 3389;
    if (port <= 0 || port > 65535) throw new Error("rdp/start: port must be between 1 and 65535");
    const width = Number(input.width) || 1280;
    const height = Number(input.height) || 800;
    if (width < 640 || width > 3840 || height < 480 || height > 2160) {
      throw new Error("RDP desktop size must be within 640x480 .. 3840x2160");
    }
    const certificatePolicy = String(input.certificatePolicy || "prompt");
    if (!["prompt", "strict", "accept-temporarily"].includes(certificatePolicy)) {
      throw new Error("rdp/start: certificatePolicy must be prompt, strict or accept-temporarily");
    }
    closeRdpFixture();
    rdpSessionId = `visual-rdp-${Math.random().toString(36).slice(2, 8)}`;
    const sessionId = rdpSessionId;
    rdpDial(sessionId);
    result = {
      sessionId,
      host,
      port,
      useNla: input.useNla !== false,
      certificatePolicy,
      clipboard: input.clipboard !== false,
      reconnectAttempts: Number(input.reconnectAttempts) || 5,
    };
  }
  else if (method === "rdp/resize") {
    // 对齐真实 sidecar 的 resize 语义（重连生效）：先发 connecting 再
    // connected，桌面帧尺寸随请求值重推。
    const input = params as Record<string, unknown>;
    const sessionId = String(input.sessionId ?? "");
    if (!sessionId || sessionId !== rdpSessionId) throw new Error("RDP session was not found");
    const width = Number(input.width) || 1280;
    const height = Number(input.height) || 800;
    if (width < 640 || width > 3840 || height < 480 || height > 2160) {
      throw new Error("RDP desktop size must be within 640x480 .. 3840x2160");
    }
    RDP_DESKTOP_W = width;
    RDP_DESKTOP_H = height;
    emitRdpState("connecting");
    setTimeout(() => rdpStartDesktop(sessionId), 120);
    result = { sessionId, success: true, reconnected: true };
  }
  else if (method === "rdp/input" || method === "rdp/set-clipboard") result = { success: true };
  else if (method === "rdp/reconnect") {
    const sessionId = String((params as Record<string, unknown>)?.sessionId || "");
    if (!sessionId || sessionId !== rdpSessionId) throw new Error("RDP session was not found");
    stopRdpFrames();
    rdpDial(sessionId);
    result = { sessionId, success: true };
  }
  else if (method === "rdp/close") {
    closeRdpFixture();
    result = { success: true };
  }
  else if (method === "rdp/list") {
    result = {
      sessions: rdpSessionId
        ? [{ sessionId: rdpSessionId, workbenchId: context.workbenchId, host: "rdp.demo.internal", port: 3389, username: "demo", hasPassword: true, useNla: true, certificatePolicy: "prompt", clipboard: true, createdAt: Math.floor(Date.now() / 1000) }]
        : [],
    };
  }
  else if (method === "rdp/certificate/resolve") {
    const input = params as Record<string, unknown>;
    // mock 偏差 2/3 对齐：一次性注册表语义——resolve 必须携带当前签发的
    // challengeId；未知/已决 id 报错（走查前端 showError 分支可达）。
    const challengeId = String(input.challengeId ?? "");
    if (!rdpCertChallengeId || challengeId !== rdpCertChallengeId) {
      throw new Error("RDP certificate challenge was not found or already resolved");
    }
    rdpCertChallengeId = "";
    if (rdpCertTimeoutTimer) {
      window.clearTimeout(rdpCertTimeoutTimer);
      rdpCertTimeoutTimer = 0;
    }
    const accepted = input.accept === true;
    if (accepted && rdpCertGate) {
      const gate = rdpCertGate;
      rdpCertGate = null;
      gate();
    } else if (!accepted) {
      // 拒绝 = fail-closed 终态（对齐真实 verify 失败路径）。
      emitRdpState("error", { errorKind: "certificate", error: "certificate rejected" });
    }
    result = { success: true };
  }
  else if (method === "otp/list") {
    result = {
      entries: otpEntriesState.map(({ secret, ...rest }) => ({ ...rest, hasSecret: secret.length > 0 })),
      bindings: { ...otpBindingsState },
    };
  }
  else if (method === "otp/save") {
    const input = (params || {}) as Record<string, unknown>;
    const id = String(input.id || "");
    const secret = String(input.secret || "");
    const digits = Math.min(10, Math.max(4, Number(input.digits) || 6));
    const period = Math.max(1, Number(input.period) || 30);
    if (id) {
      const entry = otpEntriesState.find((item) => item.id === id);
      if (!entry) throw new Error("otp: no such entry");
      entry.otpType = input.otpType === "hotp" ? "hotp" : "totp";
      entry.issuer = String(input.issuer || "");
      entry.username = String(input.username || "");
      if (secret) entry.secret = secret;
      entry.algorithm = String(input.algorithm || "SHA1");
      entry.digits = digits;
      entry.period = period;
      if (input.otpType === "hotp") entry.counter = Number(input.counter) || 0;
      entry.updatedAt = Math.floor(Date.now() / 1000);
      result = { entry: { ...entry, secret: undefined, hasSecret: entry.secret.length > 0 } };
    } else {
      if (!secret) throw new Error("otp: secret required");
      const entry: MockOtpEntry = {
        id: `otp-visual-${++otpSeq}`,
        otpType: input.otpType === "hotp" ? "hotp" : "totp",
        issuer: String(input.issuer || ""),
        username: String(input.username || ""),
        secret,
        algorithm: String(input.algorithm || "SHA1"),
        digits,
        period,
        counter: input.otpType === "hotp" ? Number(input.counter) || 0 : null,
        createdAt: Math.floor(Date.now() / 1000),
        updatedAt: Math.floor(Date.now() / 1000),
      };
      otpEntriesState.push(entry);
      result = { entry: { id: entry.id, otpType: entry.otpType, issuer: entry.issuer, username: entry.username, hasSecret: true, algorithm: entry.algorithm, digits: entry.digits, period: entry.period, counter: entry.counter } };
    }
  }
  else if (method === "otp/delete") {
    const id = String((params as Record<string, unknown>)?.id || "");
    const index = otpEntriesState.findIndex((item) => item.id === id);
    if (index >= 0) otpEntriesState.splice(index, 1);
    for (const [connectionId, bound] of Object.entries(otpBindingsState)) {
      if (bound === id) delete otpBindingsState[connectionId];
    }
    result = { deleted: index >= 0 };
  }
  else if (method === "otp/generate") {
    const id = String((params as Record<string, unknown>)?.entryId || "");
    const entry = otpEntriesState.find((item) => item.id === id);
    if (!entry) throw new Error("otp: no such entry");
    result = fakeOtpCode(entry);
  }
  else if (method === "otp/bind") {
    const input = (params || {}) as Record<string, unknown>;
    otpBindingsState[String(input.connectionId || "")] = String(input.entryId || "");
    result = { success: true };
  }
  else if (method === "otp/unbind") {
    const connectionId = String((params as Record<string, unknown>)?.connectionId || "");
    const removed = delete otpBindingsState[connectionId];
    result = { removed };
  }
  else if (method === "otp/import-qr") {
    // 无真解码器：返回确定性的演示条目草稿，让「导入二维码」在夹具里可走查。
    result = { otpType: "totp", issuer: "QR Import", label: "QR Import:demo@example.com", secretBase32: "JBSWY3DPEHPK3PXP", algorithm: "SHA1", digits: 6, period: 30, counter: null };
  }
  else if (method === "sftp/bookmarks/list") {
    result = { bookmarks: bookmarksState.map((bookmark) => ({ ...bookmark })) };
  }
  else if (method === "sftp/bookmarks/save") {
    const input = (params || {}) as Record<string, unknown>;
    const label = String(input.label || "").trim();
    const path = String(input.path || "").trim();
    if (!label || !path) throw new Error("sftp/bookmarks/save: label and path are required");
    const now = Math.floor(Date.now() / 1000);
    const bookmark: MockBookmark = { id: `bm-visual-${++bookmarkSeq}`, label, path, createdAt: now, updatedAt: now };
    bookmarksState.push(bookmark);
    result = { bookmark };
  }
  else if (method === "sftp/bookmarks/delete") {
    const id = String((params as Record<string, unknown>)?.id || "");
    const index = bookmarksState.findIndex((bookmark) => bookmark.id === id);
    if (index >= 0) bookmarksState.splice(index, 1);
    result = { success: true, removed: index >= 0 };
  }
  // 监控面板方法族（计划 §4-B6，契约见 Lane A §1）：语义逐条对齐真实 sidecar。
  else if (method === "monitor/start") {
    const connectionId = String((params as Record<string, unknown>)?.connectionId || "");
    const existing = mockMonitorTasks.get(connectionId);
    if (existing) result = { state: existing.state, since: existing.since };
    else {
      const task = { state: monUnsupported ? "unsupported" : "connecting", since: Date.now(), phase: 0 };
      mockMonitorTasks.set(connectionId, task);
      result = { state: task.state, since: task.since };
    }
  }
  else if (method === "ssh/multi-exec") {
    const input = params as Record<string, unknown>;
    const targets = Array.isArray(input.targets) ? input.targets.map(String) : [];
    result = {
      runs: targets.map((connectionId, index) => ({
        connectionId,
        success: index !== 1,
        ...(index === 1 ? { error: "No live SSH session for connection" } : { exitCode: 0, output: "mock multi-exec ok", truncated: false }),
        durationMs: 1 + index,
      })),
      stoppedEarly: false,
    };
  }
  else if (method === "sftp/relay/start") {
    const input = params as Record<string, unknown>;
    const sourcePath = String(input.sourcePath || "");
    const name = sourcePath.split("/").filter(Boolean).pop() || "item";
    const taskId = `relay-${Date.now()}-${++mockRelaySeq}`;
    const size = 1024 * 1024;
    mockRelayTasks.set(taskId, {
      taskId,
      kind: sourcePath.endsWith(".log") ? "file" : "dir",
      sourceConnectionId: String(input.sourceConnectionId || ""),
      targetConnectionId: String(input.targetConnectionId || ""),
      sourcePath,
      targetDir: String(input.targetDir || "/"),
      fileName: name,
      size,
      transferred: 0,
      status: "running",
      startedAt: Date.now(),
      files: 1,
      dirs: sourcePath.endsWith(".log") ? 0 : 1,
    });
    result = { taskId, kind: sourcePath.endsWith(".log") ? "file" : "dir", files: 1, dirs: sourcePath.endsWith(".log") ? 0 : 1, totalBytes: size };
  }
  else if (method === "sftp/relay/list") {
    for (const task of mockRelayTasks.values()) {
      if (task.status === "running") {
        task.transferred = Math.min(task.size, task.transferred + Math.ceil(task.size / 4));
        if (task.transferred >= task.size) task.status = "completed";
      }
    }
    result = { tasks: [...mockRelayTasks.values()] };
  }
  else if (method === "sftp/relay/cancel") {
    const taskId = String((params as Record<string, unknown>)?.taskId || "");
    const task = mockRelayTasks.get(taskId);
    if (task) task.status = "cancelled";
    result = { taskId, status: task ? task.status : "unknown" };
  }
  else if (method === "sftp/relay/history") {
    result = { tasks: [...mockRelayTasks.values()].filter((task) => task.status !== "running") };
  }
  else if (method === "monitor/stop") {
    const connectionId = String((params as Record<string, unknown>)?.connectionId || "");
    mockMonitorTasks.delete(connectionId);
    result = { state: "stopped" };
  }
  else if (method === "monitor/status") {
    // error/primaryInterface 仅在有意义时序列化（Lane A TaskStatusRow 的 Option
    // 字段 skip_serializing_if）：unsupported 带错误文案；live 带探测到的主网卡
    // （与 snapshot 样本的 iface 一致）；connecting 两者皆缺省省略。
    result = {
      tasks: [...mockMonitorTasks.entries()].map(([connectionId, task]) => ({
        connectionId,
        state: task.state,
        since: task.since,
        ...(task.state === "unsupported" ? { error: "remote counters unavailable on this host" } : {}),
        ...(task.state === "live" ? { primaryInterface: "eth0" } : {}),
      })),
    };
  }
  else if (method === "monitor/snapshot") {
    const input = (params ?? {}) as { connectionIds?: unknown; points?: unknown };
    const wanted = Array.isArray(input.connectionIds) && input.connectionIds.length
      ? input.connectionIds.map((id) => String(id))
      : [...mockMonitorTasks.keys()];
    // points 语义对齐 Lane A clamp_points（monitor.rs）：缺省/非自然数 → 默认
    // SNAPSHOT_DEFAULT_POINTS(120)，否则收进 1..FAST_RING_CAP(720)。
    const requested = Number(input.points);
    const points = Number.isInteger(requested) && requested >= 0
      ? Math.min(Math.max(requested, 1), MONITOR_POINTS_MAX)
      : MONITOR_POINTS_DEFAULT;
    const samples: Record<string, unknown> = {};
    for (const connectionId of wanted) {
      const task = mockMonitorTasks.get(connectionId);
      // 无任务的连接在 samples 中无条目（Lane A 契约）。
      if (!task) continue;
      if (monUnsupported) {
        samples[connectionId] = { state: "unsupported", live: null, history: [], details: null };
        continue;
      }
      // 相位计数器语义：phase = 自 start 起收到的快照拍数（每次 snapshot 前移一拍）；
      // phase>=2 才转 live（首拍保持 connecting 模拟握手窗口），liveCount = min(phase-1, points)。
      task.phase += 1;
      if (task.state === "connecting" && task.phase >= 2) task.state = "live";
      const liveCount = Math.min(task.phase - 1, points);
      const history: Array<Record<string, unknown>> = [];
      for (let i = 0; i < points; i += 1) {
        const t = Date.now() - (points - 1 - i) * MONITOR_SAMPLE_INTERVAL_MS;
        // 窗口外（首个样本之前）一律 Gap：iface 断档/采集缺失的 sparkline 分段标记。
        if (i < points - liveCount) history.push({ t, gap: true });
        else history.push(mockMonitorSample(i, task.phase, t));
      }
      samples[connectionId] = {
        state: task.state,
        live: liveCount > 0 ? history[history.length - 1] : null,
        history,
        details: task.state === "live" ? mockMonitorDetails : null,
      };
    }
    result = { samples };
  }
  else if (method === "monitor/details") {
    const connectionId = String((params as Record<string, unknown>)?.connectionId || "");
    if (!mockMonitorTasks.has(connectionId)) throw new Error(`[mockDbxHost] monitor/details: no monitor task for ${connectionId}`);
    result = mockMonitorDetails;
  }
  // 严格化（docs/MOCK_HOST_STRICTNESS_PLAN.zh-CN.md）：未实现的方法显式
  // 报错而非静默成功——静默成功会把调用侧的方法名/参数回归吞成「成功」，
  // 让 GUI 走查与真实宿主行为系统性背离。处理三选一见
  // scripts/mock_host_registry_check.mjs（实现桩 / ALLOWLIST / SKIP）。
  else throw new Error(`[mockDbxHost] unimplemented method: ${method}`);
  return result as T;
};

window.dbxPlugin = {
  ready: Promise.resolve(context),
  context,
  appearance,
  theme,
  get locale() {
    return currentLocale;
  },
  request,
  invoke,
  notify: async () => undefined,
  // 新建会话按钮的桥调用：mock 只记录参数（控制台可见），不真的开 tab。
  // Mirrors the §11 host authority: the plugin payload stays under context.plugin while plugin-supplied
  // reserved fields (workbenchId/restored/surface) are always dropped and the identity is injected by the mock (host)
  // generated identity is injected — an early test surface for host A1 behavior.
  openWorkbench: async (contributionId, childContext, options) => {
    console.info("[mock] openWorkbench", contributionId, childContext, options);
    const payload = (childContext && typeof childContext === "object" && !Array.isArray(childContext) ? childContext : {}) as Record<string, unknown>;
    delete payload.workbenchId;
    delete payload.restored;
    delete payload.surface;
    const hostContext = {
      ...payload,
      workbenchId: `mock-workbench-${++mockOpenWorkbenchSeq}`,
      restored: false,
      surface: "tab",
    };
    (window as unknown as { __dbxMockOpenWorkbench?: unknown[] }).__dbxMockOpenWorkbench ??= [];
    (window as unknown as { __dbxMockOpenWorkbench: unknown[] }).__dbxMockOpenWorkbench.push({ contributionId, context: hostContext });
  },
  setTitle: async (title) => { mockWorkbenchTitle = title || "Production SSH"; },
  getTitle: async () => mockWorkbenchTitle,
  sendBinary: async (channel, data) => {
    if (channel.startsWith("sftp/upload/")) {
      const bytes = typeof data === "string" ? Uint8Array.from(atob(data), (value) => value.charCodeAt(0)) : data instanceof Uint8Array ? data : new Uint8Array(data);
      const offset = Number(new DataView(bytes.buffer, bytes.byteOffset, 8).getBigUint64(0, false));
      const taskId = channel.slice("sftp/upload/".length);
      const nextOffset = offset + Math.max(0, bytes.byteLength - 8);
      for (const listener of eventListeners) listener({ method: "sftp/upload/ack", params: { taskId, nextOffset } });
      // 镜像真实 sidecar 的 staging 进度事件（phase 字段见 issue #60 修复）。
      for (const listener of eventListeners) listener({ method: "sftp/transfer/progress", params: { taskId, direction: "upload", transferred: nextOffset, size: 0, phase: "staging", status: "running" } });
      return;
    }
    if (channel.startsWith("docker/terminal/in/")) {
      const bytes = typeof data === "string" ? Uint8Array.from(atob(data), (value) => value.charCodeAt(0)) : data instanceof Uint8Array ? data : new Uint8Array(data);
      const terminalId = channel.slice("docker/terminal/in/".length);
      const inputSequence = Number(new DataView(bytes.buffer, bytes.byteOffset, 8).getBigUint64(0, false));
      emitDockerTerminalEvent("docker/terminal/inputAck", { terminalId, sequence: inputSequence });
      if (mockDockerTerminalActive === terminalId) {
        const typed = new TextDecoder().decode(bytes.slice(8));
        setTimeout(() => emitDockerTerminalFrame(terminalId, typed.replace(/\r/g, "\r\n")), 12);
      }
      return;
    }
    if (channel.startsWith("local/terminal/in/")) {
      const bytes = typeof data === "string" ? Uint8Array.from(atob(data), (value) => value.charCodeAt(0)) : data instanceof Uint8Array ? data : new Uint8Array(data);
      const inputSequence = Number(new DataView(bytes.buffer, bytes.byteOffset, 8).getBigUint64(0, false));
      for (const listener of eventListeners) listener({ method: "local/terminal/inputAck", params: { sessionId: channel.slice("local/terminal/in/".length), sequence: inputSequence } });
      const typed = new TextDecoder().decode(bytes.slice(8));
      setTimeout(() => emitLocalTerminal(`${typed}\r\n${localCommandMarks(typed.trim())}dbx-mock echo: ${typed.trim()}\r\n${localDoneMarks(0)}${localPromptMarks("/Users/demo")}`), 12);
      return;
    }
    if (!channel.startsWith("ssh/terminal/in/")) return;
    const bytes = typeof data === "string" ? Uint8Array.from(atob(data), (value) => value.charCodeAt(0)) : data instanceof Uint8Array ? data : new Uint8Array(data);
    const inputSequence = Number(new DataView(bytes.buffer, bytes.byteOffset, 8).getBigUint64(0, false));
    for (const listener of eventListeners) listener({ method: "ssh/terminal/inputAck", params: { sequence: inputSequence } });
    // 快速输入诊断（#33/#71）：回显键入内容，闭合 fixture 内的输入→显示环，
    // 让 WKWebView/Chromium 的按键投递差异可以在无宿主环境下复现。
    if (bytes.byteLength > 8) {
      const echoed = new TextDecoder().decode(bytes.subarray(8));
      // 走查/单测观测口：记录进站的 ssh 终端输入负载（8 字节序号之后的原文）。
      // bracketed paste 包裹验收的落点——窗口侧断言 `CSI 200~ … 201~` 哨兵。
      const captureHost = window as unknown as { __mockSshInputPayloads?: string[] };
      captureHost.__mockSshInputPayloads ??= [];
      captureHost.__mockSshInputPayloads.push(echoed);
      // 真实 PTY 的 onlcr 会把 \r 转成 \r\n；夹具直发 \r 只会让光标回到行首、
      // 后续回显互相覆盖（建议命令/批量发送走查时表现为"命令消失"）。
      // canonical 行规程把控制键按 caret 记法回显成可打印文本（↑ → 字面
      // "^[[A"，光标不动，#150 堡垒机实测形态）：原样回显 ESC 字节会被 xterm
      // 解释成光标移动/控制效果，与真实 bastion 相悖，也让交互提示守卫的
      // 回归夹具失真（提示行被光标上移搅乱）。
      const caretEcho = echoed
        .replace(/\u001b\[[0-9;]*[A-Za-z~]/g, (sequence) => `^[${sequence.slice(1)}`)
        .replace(/\u001bO([A-Za-z0-9])/g, "^[O$1")
        .replace(/\u001b/g, "^[");
      const display = caretEcho.endsWith("\r") ? `${caretEcho.slice(0, -1)}\r\n` : caretEcho;
      // ?aifix=1（Warp AI 对齐批）：逐键回显进行缓冲，回车整行改道「E/C →
      // 失败输出（含敏感值）→ D exit 2 → 提示符」633 全链路——E 帧必须带完整
      // 命令行，否则 App 侧 commandMarker 残留上一条命令、D 码张冠李戴。
      if (aiFixFixture) {
        if (echoed.endsWith("\r")) {
          const command = sshTypedLine.trim();
          sshTypedLine = "";
          if (command) {
            setTimeout(() => emitTerminal(`${command}\r\n\u001b]633;E;${command}\u0007\u001b]633;C\u0007deploy failed\ntoken: ghp_${"a".repeat(36)}\nDB_PASSWORD=hunter2\r\n\u001b]633;D;2\u0007\u001b]133;D;2\u0007\u001b]633;A\u0007user@demo:~$ `), 12);
          }
          return;
        }
        sshTypedLine += echoed;
        setTimeout(() => emitTerminal(display), 12);
        return;
      }
      setTimeout(() => emitTerminal(display), 12);
    }
  },
  onEvent: (listener) => { eventListeners.add(listener); return () => eventListeners.delete(listener); },
  onBinary: (listener) => { binaryListeners.add(listener); return () => binaryListeners.delete(listener); },
  onAppearanceChange: (listener) => { appearanceListeners.add(listener); listener(appearance); return () => appearanceListeners.delete(listener); },
  // 镜像真桥 API 面（X-P5 裁剪幽灵 API）：真桥只有 onContext（注册不立即回调，
  // 初始 context 经 api.ready / host.getContext）；locale 经 onEvent 的 env 推送。
  onContext: (listener) => { contextListeners.add(listener); return () => contextListeners.delete(listener); },
  decodeBase64: (value) => Uint8Array.from(atob(value), (character) => character.charCodeAt(0)),
  encodeBase64: base64,
  workbenchState: { set: async () => undefined },
  clipboard: { readText: async () => "", writeText: async () => undefined },
  // 宿主 host.saveFile mock（Host API 1.1，单次整包落盘桥）：与真实宿主同形——
  // fileName 去路径分隔符、整包 Uint8Array 接受、成功返回 { path }。
  saveFile: async (options, data) => {
    const bytes = typeof data === "string" ? Uint8Array.from(atob(data), (c) => c.charCodeAt(0)) : new Uint8Array(data instanceof ArrayBuffer ? data : (data as Uint8Array).buffer);
    void bytes;
    return { path: (options.fileName || "download.bin").split(/[\\/]/).pop() || "download.bin" };
  },
  fileTransfer: {
    pick: async () => ({ files: [] }),
    read: async () => ({ dataBase64: "", length: 0, eof: true }),
    beginSave: async () => ({ handleId: "visual-save-handle-0001", chunkBytes: 262144 }),
    write: async (_handleId, offset, data) => {
      // 字符串载荷为 base64；确认的是解码后的字节数，与二进制载荷同义。
      const written = typeof data === "string" ? atob(data).length : data.byteLength;
      return { written, nextOffset: offset + written };
    },
    finish: async () => undefined,
    cancel: async () => undefined,
    onDragState: () => () => undefined,
    onDrop: () => () => undefined,
  },
  // 宿主 host.storage mock（Host API 1.2，pluginHostBridge storage 命名空间同形）：
  // 与真实 web 宿主同形由 localStorage 兜底（键名不变；字符串值原样、对象 JSON
  // 编码），刷新/重开不丢——?render=dom / mock 走查依赖该语义；opaque origin
  // 等不可用场景退化为内存 Map。get 未命中返回 null，set(undefined) 归一化为 null。
  capabilities: { storage: true, connectionsApi: true, workbenchTitle: true, ...(aiPanelOn ? { ai: true } : {}), ...(aiCompletionOn ? { aiCompletion: true, aiRecommendations: true } : {}) },
  storage: (() => {
    let ls: Storage | null = null;
    try {
      window.localStorage.setItem("__dbx_mock_storage_probe__", "1");
      window.localStorage.removeItem("__dbx_mock_storage_probe__");
      ls = window.localStorage;
    } catch {
      ls = null;
    }
    const mem = new Map<string, string>();
    const write = (key: string, value: unknown) => {
      const raw = typeof value === "string" ? value : JSON.stringify(value);
      if (ls) ls.setItem(key, raw);
      else mem.set(key, raw);
    };
    const read = (key: string): unknown => {
      const raw = ls ? ls.getItem(key) : (mem.get(key) ?? null);
      if (raw === null) return null;
      try {
        const parsed = JSON.parse(raw);
        return parsed !== null && typeof parsed === "object" ? parsed : raw;
      } catch {
        return raw;
      }
    };
    return {
      get: async (key: string) => read(key),
      set: async (key: string, value: unknown) => {
        write(key, value === undefined ? null : value);
        return null;
      },
      delete: async (key: string) => {
        if (ls) ls.removeItem(key);
        else mem.delete(key);
        return null;
      },
    };
  })(),
};
queueMicrotask(() => document.dispatchEvent(new CustomEvent("dbx-plugin-init", {
  // ?panel=monitor：监控面板独立 tab 走查（main.ts isMonitorContribution 路由；
  // ?mon= 控制采样叙事，?sessions=1 走 sessions 回退源叙事）。
  detail: {
    contributionId: fixtureParams.get("panel") === "monitor" ? "io.dbx.ssh.monitor"
      : fixtureParams.get("tunnels") === "quick" ? "io.dbx.ssh.tunnels.quick"
      : fixtureParams.has("tunnels") ? "io.dbx.ssh.tunnels"
      : "io.dbx.ssh.workbench",
  },
})));

// mock 专有调试入口（真实桥无此字段）：切换 locale 并经 onEvent 投递
// {type:"env", locale}（镜像真桥 updateLocale），供 mock.html 控制台 / 单测
// 走查 i18n 切换链（瞬态 notice 不随切语重译的 R5-P2-2 维持豁免，不在本夹具
// 模拟范围）。
// Sequence number of mock host instances injected by openWorkbench (host-authority simulation, spec §11).
let mockOpenWorkbenchSeq = 0;
// AI 面板会话记录（Warp AI 对齐批）：smoke 走查断言 host.ai.openConversation
// 的入参（title/prompt/context 快照与脱敏效果）。
(window as unknown as { __dbxMockAiConversations?: Array<Record<string, unknown>> }).__dbxMockAiConversations = aiConversations;
(window as unknown as { __dbxMockAiGenerations?: Array<Record<string, unknown>> }).__dbxMockAiGenerations = aiGenerations;
(window as unknown as { __dbxMockAiRecommendations?: () => { pushes: number; clears: number } }).__dbxMockAiRecommendations = () => ({ pushes: aiRecommendations.length, clears: aiRecommendationClears });
(window as unknown as { __dbxMockSetLocale?: (next: string) => void }).__dbxMockSetLocale = (next: string) => {
  currentLocale = next || "en";
  for (const listener of eventListeners) listener({ type: "env", locale: currentLocale });
};

// mock 专有调试入口：把本地终端打入退出态（验证退出覆盖层/退出码显示）。
(window as unknown as { __dbxMockExitLocal?: () => void }).__dbxMockExitLocal = () => {
  if (!localSessionId) return;
  const sessionId = localSessionId;
  localExited = true;
  for (const listener of eventListeners) listener({ method: "local/session/state", params: { sessionId, state: "exited", exitCode: 127 } });
};

// mock 专有调试入口：向 SSH 可视会话注入一段终端输出（issue #150 交互提示
// 守卫走查用——在页面里摆出 MFA/验证码/选择菜单等远端提示行，验证 ↑/↓ 与
// 建议/ghost 浮层让位远端）。语义与真实 PTY 输出一致（走既有 binary 帧）。
(window as unknown as { __dbxMockEmitTerminal?: (text: string) => void }).__dbxMockEmitTerminal = (text: string) => {
  emitTerminal(text);
};

// 供单元测试（mockDbxHost.spec.ts）以模块形式动态导入并重置状态。
export {};
