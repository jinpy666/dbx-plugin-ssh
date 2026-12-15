// 终端回车行采集（history 面板数据源的兜底路径）：commandHistory 的既有
// 采集点（命令弹窗/建议自动执行/OSC 633 E 帧/批量发送）都覆盖不到「用户在
// 终端提示符下手动敲命令回车」——SSH 会话远端没有 shell integration 时 E 帧
// 不存在，直接键入的命令从不入史（此前按"真实降级"有意不做）。这里补上
// 回车点的纯判定：门过滤 + 回显对照。安全底线是凭据类输入（sudo/ssh/su
// 密码提示等关回显场景）绝不入史——对照失败的行宁可漏采（Tab 补全/方向键
// 编辑会让模型行失真），不能错采。
// 部分逻辑参考 apolloqi123/dbx-plugin-remotex（MIT）：提示符边界锚定、
// 召回编辑完整提取与提示行应答拒采。

// 回车执行点（Ctrl+C 是清行不是执行）：远端未装 shell integration 的
// SSH 会话没有 OSC 633 E 帧，手动键入的命令只有这里能入 commandHistory
// （↑ history 面板的数据源）。门过滤 + 回显对照见 lib/terminalEnterCapture.ts。

import { isAuthChallengeLine, isSelectionPromptLine } from "./interactivePromptGuard";
import { isPasswordPromptLine } from "./terminalPromptHints";

/** 回车采集的门条件（调用方逐项传入，保持纯函数可测）。 */
export interface EnterCaptureGates {
  /** xterm alternate buffer（vim/tmux/htop 等整屏程序，回车是交互不是命令）。 */
  alternateActive: boolean;
  /** zmodem/trzsz/串口上传等传输占用输入流。 */
  transferBusy: boolean;
  /** OSC 633 E..D 之间（有 shell integration 时命令运行中；无则恒 false）。 */
  shellCommandActive: boolean;
}

/** 回车行是否值得尝试采集：空行、整屏程序、传输占用、命令运行中一律不采。 */
export function canCaptureEnterLine(line: string, gates: EnterCaptureGates): boolean {
  return Boolean(line.trim()) && !gates.alternateActive && !gates.transferBusy && !gates.shellCommandActive;
}

/**
 * 回显对照：模型行（pendingTerminalInput 累积的键入）必须原样出现在光标前
 * 的屏幕文本中。回显是「这不是密码提示」的证据——shell 关闭回显时（密码、
 * read -s）屏幕上不会有这些字符，此时拒采。null = 屏幕不可测（测试环境/
 * 渲染器未就绪），放行走保守降级（与没有该防线时的旧行为一致）。
 */
export function echoConfirmsLine(echoText: string | null, line: string): boolean {
  if (echoText === null) return true;
  return Boolean(line.trim()) && echoText.includes(line);
}

/**
 * 从屏幕回显文本提取真实执行的命令（issue #169）：模型行只是键入前缀，
 * Tab 补全/历史展开由 shell 在回显里改写（键入 `cd blen` + Tab，屏幕是
 * `user@h:~$ cd blender/`，模型停在 `cd blen`）。提取法：以 trim 后的模型行
 * 在屏幕文本中的首次出现位置为锚（提示符在前、命令在后，首次出现即命令区
 * 起点；对照门已保证它是子串），取锚点到光标（屏幕文本末尾）——即 shell
 * 实际要执行的行。定位失败（理论上门已挡，防御）返回 null，调用方回落
 * 模型行，不劣于旧行为。
 */
export function extractEchoedCommand(echoText: string | null, line: string, requireTrustedStart = false): string | null {
  const trimmed = line.trim();
  if (!trimmed) return null;
  if (echoText === null) return null;
  const candidates = commandStartCandidates(echoText);
  // 锚点必须落在命令起点候选上：提示符本身（主机名/cwd/venv 名）可能包含与
  // 模型行同形的文本，直接取首次出现会把提示符尾巴带进命令。反过来，行内
  // 已有定界符却没有任何候选匹配模型行，说明模型行残留的是召回命令的中间
  // 片段（↑ 前的旧前缀/子串），不是命令开头——拒采，绝不从中间起锚。
  const anchor = candidates.find((start) => echoText.startsWith(trimmed, start));
  if (anchor !== undefined) {
    // 有改写轨迹（模型已知失真）时，只信「提示符尾」之后的第一个命令起点：
    // 命中点若在命令体内（重定向 `> ` / 变量 `$ ` 之后），是旧前缀恰好撞上
    // 命令中段（输入 out 后 ↑ 召回 `ls > out.txt`），前面那段命令会被裁掉。
    // 多定界符提示符（`user@host:~> $ `）允许跨越纯提示符尾巴。
    if (requireTrustedStart && anchor > 0) {
      const firstBoundary = candidates.find((candidate) => candidate > 0) ?? 0;
      // 首个定界符之前不像提示符（`❯ ls > `）时，它其实是命令体重定向——
      // 整行没有可信边界，拒采（否则从 `> ` 处起锚会裁掉 `❯ ls` 一部分）。
      if (!looksLikePromptPrefix(echoText.slice(0, firstBoundary))) return null;
      // 多定界符提示符（`user@host:~> $ `）允许跨越纯提示符尾巴，但尾巴里
      // 必须含真正的提示符终止符（$/#!/%）——`>> $file` 这种命令体内的
      // 重定向链不算，否则旧前缀会命中命令中段。
      const gap = echoText.slice(firstBoundary, anchor);
      const promptTail = /^[\s$%#>]*$/.test(gap) && /[$#%]/.test(gap);
      if (anchor !== firstBoundary && !promptTail) return null;
    }
    const extracted = echoText.slice(anchor).trim();
    return extracted || null;
  }
  // 无边界匹配时：提示符不含任何定界符（`❯ ` 一类）→ 首次出现即唯一可用
  // 的证据（模型准确时它就是命令开头）；已有定界符而模型行只出现在命令中间
  // （↑ 前的旧前缀/召回命令子串）→ 拒采。首个定界符之前出现的模型行允许
  // 走回落（提示符本身没有定界符，行内第一个定界符属于命令体）。
  const fallback = echoText.indexOf(trimmed);
  if (fallback < 0) return null;
  const firstBoundary = candidates.find((candidate) => candidate > 0);
  // 行内容被整体替换过（↑ 召回）且行内没有可信提示符边界：模型旧前缀与
  // 召回命令可能只是巧合同形（`❯ docker ps` / 旧前缀 `ps`），没有任何证据
  // 能定位命令起点——宁可漏采。
  if (requireTrustedStart && (firstBoundary === undefined || !looksLikePromptPrefix(echoText.slice(0, firstBoundary)))) {
    return null;
  }
  if (firstBoundary !== undefined && fallback > firstBoundary) return null;
  const extracted = echoText.slice(fallback).trim();
  return extracted || null;
}

// —— 模型失真回退采集（issue #192）——键入模型在两类高频操作后与真实行失
// 真，echoConfirmsLine 一律拒采，表现为 cp/mv（Tab 补全路径后继续键入）与
// sh 脚本（↑ 召回再改参数）永不入史：
// - Tab（0x09）不进模型，补全插入段丢失——此后键入的字符全部追加在过期前缀
//   上，模型行永远不是屏幕行的子串（#169 的提取法只覆盖「Tab 后立即回车」）；
// - ESC 序列块（↑ 召回 / Home / End / 方向键移动）被整块跳过，模型停在空或
//   陈旧行上。
// 回退策略以屏幕为唯一事实源，证据分两级：
// - rewritePrefix：首个行改写事件时的模型行——改写前的键入都已回显，它与真
//   实行共享前缀，可作命令区起点的高质量锚；
// - rewriteProof：末次行改写事件后键入的可见字符——它必须原样出现在光标逻
//   辑行里，这是「shell 在回显」的活性证明（sudo/ssh 密码提示关回显，键入
//   永不上屏，必然失配而拒采）。
export interface LineRewriteState {
  /** 首个行改写事件时的模型行（trim 后；空 = 改写发生在行首，如 ↑ 召回）。 */
  prefix: string;
  /** 末次行改写事件后键入的可见字符（回显活性证据；退格同步削尾）。 */
  proof: string;
}

/**
 * 行改写追踪器（App.vue trackPendingInput 逐键喂入）：纯状态无副作用，单测
 * 可直接模拟「键入 → Tab/↑ 改写 → 继续键入 → 回车」的完整轨迹。snapshot()
 * 给 extractDesyncedCommand 提供证据；回车/Ctrl+C 后 reset() 开新行。
 */
export class EnterLineTracker {
  private seen = false;
  private replaced = false;
  private prefix = "";
  private proof = "";

  snapshot(): LineRewriteState {
    return { prefix: this.prefix, proof: this.proof };
  }

  /** shell 行改写事件：Tab 补全 / ESC 序列块（↑ 召回、光标移动）/ 未认领控
   *  制字节。首个事件时的模型行与真实行共享前缀，存为提取锚。 */
  noteRewrite(modelLine: string, options: { lineReplaced?: boolean } = {}): void {
    if (!this.seen) {
      this.seen = true;
      this.prefix = modelLine.trim();
    }
    if (options.lineReplaced) this.replaced = true;
    this.proof = "";
  }

  /** 可见字符键入：改写事件后的键入累积为回显活性证据。 */
  notePrintable(character: string): void {
    if (this.seen) this.proof += character;
  }

  /** 本行是否发生过行改写（Tab 补全 / ESC 序列 / 未认领控制字节）：为真时
   *  模型行已知失真，回车采集应以屏幕为唯一事实源（见 resolveEnterCommand）。 */
  hasRewrite(): boolean {
    return this.seen;
  }

  /** 行内容是否被整体替换过（↑/↓ 历史召回、Ctrl+P/N、Ctrl+R 搜索接受、Ctrl+K
   *  删至行尾等）：模型停在替换前的旧行上，绝不能拿它当命令起点锚。Tab 补全 /
   *  光标移动 / 清屏不置此位——模型仍从命令开头连续生长，锚点依旧可信。 */
  hasLineReplaced(): boolean {
    return this.replaced;
  }

  /** 退格：模型与屏幕同步失去该字符，证据尾巴同步削。 */
  noteBackspace(): void {
    this.proof = this.proof.slice(0, -1);
  }

  /** 回车采集完成 / Ctrl+C 放弃：行结束，全部复位。 */
  reset(): void {
    this.seen = false;
    this.replaced = false;
    this.prefix = "";
    this.proof = "";
  }
}

/** 提示符定界符（prompt 尾字符）+ 空白：命令区起点判定。字符类收窄到
 *  $ # % > 四类（bash/zsh/fish/oh-my-zsh 常见形态）+ 现代提示符字形
 *  ❯➜λ▸▶›»➤➔→❱（starship/P10K 第二行 `❯ `、fish 兼容字形），不收 ( ) 与
 *  ] ——venv 前缀 "(venv) " 与函数定义 "f() " 的定界语义由「边界候选集」规则
 *  天然规避（提示符末尾的 $/# 永远晚于它们出现在同一行）。 */
const PROMPT_DELIMITER = /[$#%>❯➜λ▸▶›»➤➔→❱][ \t]/g;

/**
 * 首个定界符之前的文本是否像「提示符尾」（而不是命令体）。用于「模型行被整体
 * 替换过」时的可信起点判定：只看边界紧邻的那个词——`user@host:~$`、`[root@~]#`、
 * `~/repo`、fish `~>` 这类带提示符标记的尾词算；P10K 单独成词的 `%`/`$` 算；
 * `❯`/`➜`/`λ` 也算；而 `❯ ls`、`➜ repo git:(main) ls`、`❯ echo $HOME` 的
 * 尾词是命令/参数（`ls`、`$HOME`），不算——其后的 `> ` 是命令体重定向。
 */
function looksLikePromptPrefix(text: string): boolean {
  const trimmed = text.trimEnd();
  if (!trimmed) return true;
  const words = trimmed.split(/\s+/);
  const lastWord = words[words.length - 1] ?? "";
  // 现代提示符字形（starship/P10K 第二行）。
  if (/^[❯➜λ▸▶›»➤➔→❱]$/.test(lastWord)) return true;
  // 前缀里出现提示符字形（`❯ …`、P10K 单行 `~/repo main ❯ …`）且尾词不是
  // 字形时，不能当提示符尾：字形本身已是定界符候选，前缀里更早的字形后面
  // 的 lone `#`/`$`/`%` 是命令体内容（`git commit -m "fix bug # 42"`）。
  if (/[❯➜λ▸▶›»➤➔→❱]/.test(trimmed)) return false;
  // 单独成词的定界符（Powerline 的 % / $ / #）。
  if (/^[$#%]$/.test(lastWord)) return true;
  // host:~$、[user@host ~]#、~/repo、git:、C:\ 等提示符尾巴（不含裸 `$`——
  // `$HOME` 是命令参数，不能当提示符证据）。
  if (/[@:~/\]]/.test(lastWord)) return true;
  // 首词就是 user@host / [user@host / ~/repo 的提示符核（cwd 含空格时尾词
  // 只是 `dir$`，仍要认出来）；`➜ repo git:(main) ls` 首词是字形，不在此列。
  if (/[@:~/\\]/.test(words[0] ?? "")) return true;
  // 整段无空白（root、bash-5.1$ 的 `bash-5.1`）。
  return !/\s/.test(trimmed);
}

/** 光标逻辑行里的命令起点候选：行首 + 每个提示符定界符之后的位置。定界符
 *  在命令体内同样可能出现（重定向 `> `、`$ ` 变量、注释 `# `），所以候选
 *  只是「可能是命令起点」，由调用方按锚点证据挑选——绝不盲取最后一个
 *  （会把命令前半截当提示符裁掉，见 extractDesyncedCommand）。 */
function commandStartCandidates(text: string): number[] {
  const out = [0];
  PROMPT_DELIMITER.lastIndex = 0;
  for (let match = PROMPT_DELIMITER.exec(text); match; match = PROMPT_DELIMITER.exec(text)) {
    out.push(match.index + match[0].length);
  }
  return out;
}

/** 凭据/选择/搜索 UI 提示启发闸：回退路径的第二道防线。proof 证据失灵
 *  （如 prompt 文本本身包含 proof 片段）时，形态判定兜住密码/口令/选择行，
 *  绝不把提示行当命令入史。凭据/选择复用 #150 的提示判定（同源词表，见
 *  promptCorpus.spec）；readline 反向搜索 UI 行（Ctrl+R 搜索/接受瞬间）无
 *  命令语义，一并拒采（issue #192 回退路径不得引入新垃圾形态）。 */
function looksLikeNonCommandLine(text: string): boolean {
  if (/\((?:reverse|fwd)-i-search\)/i.test(text)) return true;
  return isPasswordPromptLine(text) || isAuthChallengeLine(text) || isSelectionPromptLine(text);
}

/**
 * 屏幕行是否为「远端正在向用户提问」：整行命中提示形态，或去掉用户已键入的
 * 应答尾巴后命中（y/n、OTP、sudo 密码在回车瞬间提示行末尾已经带着应答，
 * 例如 `Please confirm (y/n): n`、`请输入验证码: 123456`）。命中一律不入史——
 * 这些不是命令，凭据应答更不能落盘。
 */
function looksLikePromptEcho(echoText: string, modelLine: string): boolean {
  // 让过用户已键入的应答再判定：`Please confirm (y/n): n`、`请输入验证码: 123456`
  // 的提示行在回车瞬间尾部已带应答；而 `❯ echo password:`（应答就是合法的
  // 整条命令）不能被命令行自身的词误杀。尾空格先裁掉，避免「应答 + 尾空格」
  // 让 endsWith 失配后又整行失配。
  const echo = echoText.trimEnd();
  const trimmed = modelLine.trim();
  if (trimmed && echo.endsWith(trimmed)) {
    return looksLikeAskText(echo.slice(0, echo.length - trimmed.length).trimEnd());
  }
  return looksLikeAskText(echo);
}

// 凭据/验证码/选择类关键词：只用于「有定界符时命令起点之前的提示符前缀」，
// 前缀正常就是提示符本身（`user@host:~$ `），误杀风险低。覆盖不带冒号收尾、
// 以 `> `/`? `/`：` 分隔的写法（`OTP > `、`Verification code > `、
// `Proceed? (y/n) > `）。英文词要求词首是行首/空白/括号——避免主机名
// `user@host:~` 这类路径误命中。
const ASK_PREFIX_PATTERN =
  /(?:^|[\s(（])(?:totp|hotp|otp|mfa|2fa|one[-\s]?time|two[-\s]?factor|verification(?:\s+code)?|authentication\s+code|authenticator(?:\s+code)?|pass(?:word|wd|code|\s?phrase)|security\s+code|recovery\s+code|access\s+code|token|secret|pin)\b|(?:^|[\s(（])please\s+enter\b|^\s*enter\b|口令|密码|验证码|动态[口令密码]|一次性密码|双因子|二次验证|请\s*(?:选择|输入|确认)|[(\[（]\s*[Yy]\s*(?:\/|、|或)\s*[Nn]\s*[)\]）]|[(\[（]\s*[Yy]\s*[)\]）]|yes\s*\/\s*no|fingerprint|continue\s+connecting\?|(?:^|[\s(（])(?:choose|select|pick)\b[^:：?？\n]{0,40}[:：?？]\s*$|(?:^|[\s(（])(?:choose|select|pick)\s+(?:an?\s+|the\s+)?(?:account|option|menu|server|target|item|number|index|host)\b|(?:continue|proceed)\s*\?/i;

/** 文本是否在询问/索要凭据或选择（提示行整行或提示前缀）。 */
function looksLikeAskText(text: string): boolean {
  const trimmed = text.trimEnd();
  if (!trimmed) return false;
  if (looksLikeNonCommandLine(trimmed)) return true;
  // 尾部分隔符（>、:、?、全角）不是既有词表的一部分：剥掉后再用既有词表判
  // 一次（`Password: > `、`(y/n) > `）。
  const stripped = trimmed.replace(/[>:$%#?？!！]+\s*$/, "").trimEnd();
  if (stripped && stripped !== trimmed && looksLikeNonCommandLine(stripped)) return true;
  return ASK_PREFIX_PATTERN.test(stripped || trimmed);
}

/** 标准 shell 提示符尾巴（`user@host:~$`、`root@host#`、`[user@host ~]#`）：
 *  路径/主机名里的 secret/token/pin 等词是目录名不是提问，命中本形态时先于
 *  关键词放行，避免 `~/secret/token/pin$ ls` 被误判成凭据询问。`Enter OTP > `
 *  与 `Password: > ` 不匹配。 */
function looksLikeShellPromptTail(prefix: string): boolean {
  const trimmed = prefix.trimEnd();
  if (!trimmed) return false;
  if (/^\[[^\]]*@[^\]]*\][$#%]?$/.test(trimmed)) return true;
  if (/^\S+@\S+:\s*.*[$#%]$/.test(trimmed)) return true;
  return /^[^\s@]+@[^\s:]+[$#%]$/.test(trimmed);
}

/** 命令起点之前的提示符前缀是否在询问/索要凭据或选择。 */
function looksLikeAskPrefix(prefix: string): boolean {
  if (looksLikeShellPromptTail(prefix)) return false;
  return looksLikeAskText(prefix);
}

/**
 * 失真回退提取：模型行与屏幕失配时（Tab 补全后继续键入、↑ 召回后编辑），
 * 从光标逻辑行直接提取完整命令。锚点优先 rewritePrefix（首次出现——前缀在
 * 命令区开头），缺失或失配时回落 rewriteProof（最后出现——proof 是最后键入
 * 的，行内更早的同形文本都在它前面）；锚点左侧最后一个提示符定界符之后即
 * 命令。返回 null = 拒采（宁可漏采）：屏幕不可测、proof 为空（纯 ↑ 召回直
 * 接回车，无任何键入证据）、proof 未上屏（关回显的凭据输入）、提示行形态
 * 命中凭据/选择启发。
 */
export function extractDesyncedCommand(echoText: string | null, rewrite: LineRewriteState): string | null {
  if (echoText === null) return null;
  const proof = rewrite.proof.trim();
  if (!proof || !echoText.includes(proof)) return null;
  const proofAnchor = echoText.lastIndexOf(proof);
  if (proofAnchor < 0) return null;
  const candidates = commandStartCandidates(echoText);
  const prefix = rewrite.prefix.trim();
  let start = -1;
  if (prefix) {
    // 前缀锚只在命令起点候选上可信：模型行是命令开头，必须紧贴行首或某个
    // 定界符之后。出现在命令中间的残余同形子串（先敲 `ps` 再 ↑ 召回
    // `docker ps`）不能当锚，否则会把命令前半截当提示符裁掉。
    const matched = candidates.some((candidate) => candidate <= proofAnchor && echoText.startsWith(prefix, candidate));
    if (matched) {
      // 前缀匹配只证明「命令起点不晚于这里」；真正起点是更早的提示符边界。
      // 命令体内同样可能有 `> ` / `$ `（重定向/变量），从匹配点起裁会把
      // 它前面那段命令丢掉（敲 `out` 后 ↑ 召回 `ls > out.txt` 再追加参数）。
      const firstBoundary = candidates.find((candidate) => candidate > 0 && candidate <= proofAnchor);
      // 边界之前不像提示符（`❯ ls > `）时这是命令体重定向，不能当命令起点。
      if (firstBoundary === undefined || !looksLikePromptPrefix(echoText.slice(0, firstBoundary))) return null;
      start = firstBoundary;
    } else {
      // 前缀在首个定界符之前：提示符本身没有定界符（`❯ ` 一类），前缀位置
      // 可能是命令起点（Tab 补全路径命令体内的 `> ` 不能当前缀锚）。但没有
      // 任何定界符时（`❯ docker ps` / 旧前缀 `ps`）前缀与召回命令只是巧合
      // 同形，无法定位命令起点——宁可漏采，不从 `ps` 处裁出 `ps -a`。
      const index = echoText.indexOf(prefix);
      const firstBoundary = candidates.find((candidate) => candidate > 0);
      if (index >= 0 && firstBoundary !== undefined && index < firstBoundary) start = index;
    }
  }
  if (start < 0) {
    // 无可用前缀锚（纯 ↑ 召回后追加参数/编辑）：命令从行首提示符后的第一个
    // 定界符开始。不能取最后一个定界符——命令体内的 `> `（重定向）与
    // `$ `（变量）会被误当提示符尾巴，`ls > out.txt --verbose` 会入史成
    // `out.txt --verbose`（改完执行一遍，下次找到的命令就少了前半截）。
    const bounded = candidates.filter((candidate) => candidate > 0 && candidate <= proofAnchor);
    // 提示符完全不含定界符又没有前缀证据：无法判定提示符在哪结束，从行首
    // 截会连提示符一起入史。宁可漏采（项目安全底线），不写入带提示符的
    // 伪命令。首个定界符之前不像提示符（`❯ ls > out`）同样拒采——那是命令
    // 体重定向，从它起锚会裁掉前半截。
    const boundary = bounded[0];
    if (boundary === undefined || !looksLikePromptPrefix(echoText.slice(0, boundary))) return null;
    start = boundary;
  }
  let extracted = echoText.slice(start).trim();
  // 提示符自身可能带多个定界符（如 `user@host:~> $ `）：首个起点只切掉
  // `> `，残留的 `$ `/`% ` 仍是提示符尾巴，继续剥（`$`/`%` 不是合法命令首
  // 字符；`#` 可能是注释、`>` 可能是纯重定向命令，保留不动）。
  while (/^[$%][ \t]/.test(extracted)) extracted = extracted.slice(2).trimStart();
  if (!extracted || looksLikeNonCommandLine(echoText)) return null;
  return extracted;
}

/** ESC/SS3 序列是否整体替换行内容（↑/↓ 历史召回、Alt+./Alt+R yank/revert）：
 *  光标移动（Home/End/←→）只挪光标，行文本不变，不置 lineReplaced。 */
export function isLineReplacingEscape(data: string): boolean {
  return /(?:\u001b\[|\u001bO)[AB]/.test(data) || /\u001b[^\u001b[O]/.test(data);
}

// 会整体改写行内容的未认领控制字节：Ctrl+P/N（历史召回）、Ctrl+R/S（反向/
// 正向搜索）、Ctrl+K（删至行尾）、Ctrl+D（删光标字符）、Ctrl+Y（粘贴）、
// Ctrl+T（换位）、Ctrl+_（undo）、Ctrl+X（revert 前缀）。Ctrl+A/E/B/F/L 只
// 移动光标/清屏，行文本不变。
const HISTORY_OR_EDIT_CONTROL = /^[\u0010\u000e\u0012\u0013\u000b\u0004\u0019\u0014\u001f\u0018]$/;

/** 未认领控制字节是否整体替换行内容（见 HISTORY_OR_EDIT_CONTROL）。 */
export function isLineReplacingControlChar(character: string): boolean {
  return HISTORY_OR_EDIT_CONTROL.test(character);
}

/**
 * 回车采集的行解析（App.vue trackPendingInput 回车分支的唯一判定口）：
 * - 本行发生过行改写（Tab 补全 / ↑ 召回 / 光标移动 / 未认领控制字节）时，
 *   模型行已知失真，**先**从屏幕做失真回退提取。↑ 召回后追加参数时模型行
 *   恰好是屏幕行的子串（" --verbose" ⊂ 完整命令行），若走「子串锚定」主路径
 *   会把整条历史命令裁成参数片段入史（改完执行一遍，下次找到的命令就少了
 *   前半截）；
 * - 失真回退无证据（纯 Tab 后立即回车 / 纯 ↑ 回车）时回落主路径：Tab 场景
 *   模型前缀仍能锚定屏幕上的完整命令，纯 ↑ 场景模型行被 lineReplaced 约束
 *   拒采（无定界符提示符下宁可漏采）；
 * - 无改写事件（普通键入）维持主路径：模型行是屏幕子串即采，关回显的凭据
 *   输入因不在屏幕上而拒采。
 * 返回 null = 拒采。
 */
export function resolveEnterCommand(
  echoText: string | null,
  modelLine: string,
  rewrite: LineRewriteState,
  rewriteSeen: boolean,
  lineReplaced = false,
): string | null {
  // 远端提问（密码、OTP、选择/y-n 确认）在回车瞬间的提示行：
  // - 行内没有提示符定界符时整行判定；去掉已键入应答后仍命中的也拒采。
  // - 有定界符时只判定「命令起点之前的提示符前缀」（例如 `Enter OTP > 123456`
  //   的应答落在 `> ` 之后，整行判定会漏；而命令体里的 `[n]`、「password:」
  //   不能被误杀）。
  const hasBoundary = echoText !== null && commandStartCandidates(echoText).length > 1;
  if (echoText !== null && !hasBoundary && looksLikePromptEcho(echoText, modelLine)) return null;
  // 主路径：模型行必须在提示符后的命令起点上（extractEchoedCommand 负责边界
  // 校验），屏幕不可测时才回落到模型行（与旧行为一致的保守降级）。屏幕可测
  // 但模型行只出现在命令中间/提示符里 → 拒采，绝不从中间起锚抄一段残片。
  // 行被整体替换过（↑ 召回等）时，模型旧前缀不可信，锚点必须是可信起点。
  const primary =
    echoText === null
      ? modelLine.trim()
        ? modelLine
        : null
      : echoConfirmsLine(echoText, modelLine)
        ? extractEchoedCommand(echoText, modelLine, lineReplaced)
        : null;
  const desynced = rewriteSeen ? extractDesyncedCommand(echoText, rewrite) : null;
  let chosen: string | null;
  if (desynced && primary) {
    // 两条路径都能提取但结果不同：模型行只是「↑ 召回后追加的后缀」时屏幕
    // 提取完整；模型行本就准确、只是按过光标键（End/Home/←→）时主路径完整。
    // 被截断的结果必然是更长结果的尾部，取更长的那个。
    chosen = desynced.length >= primary.length ? desynced : primary;
  } else {
    // 失真回退无证据（纯 Tab 后立即回车 / ↑ 召回未提供 proof）时回落主路径。
    chosen = desynced ?? primary;
  }
  // 有定界符的命令行：凭据/选择形态判定要看「命令起点之前」和「首个定界符
  // 之前」两段——`Enter OTP > 123456` 的应答落在 `> ` 之后，只查命令前缀
  // 会漏；关回显的 `read -s -p 'Enter password > '` 里键入的密码没回显，
  // 命令锚点反而会落在提示词中间，只查首个定界符之前才拦得住。正常命令的
  // 前缀只是提示符，不会误杀。
  if (chosen && echoText !== null && hasBoundary) {
    const firstBoundary = commandStartCandidates(echoText).find((candidate) => candidate > 0) ?? 0;
    const chosenIndex = echoText.lastIndexOf(chosen);
    if (
      looksLikeAskPrefix(echoText.slice(0, firstBoundary)) ||
      (chosenIndex >= 0 && looksLikeAskPrefix(echoText.slice(0, chosenIndex)))
    ) {
      return null;
    }
  }
  return chosen;
}

// —— 续行合并（issue #192 多行/续行场景）——反斜杠续行命令（cp 长路径、
// 多行管道）按物理行逐次回车采集会碎成多条；与远端历史文件导入的
// parseShellHistoryText 同语义：尾奇数反斜杠 = 续行，暂存待下一行拼接。

/** 尾部是否为奇数个反斜杠（偶数个是字面量转义，不是续行）。 */
export function endsWithLineContinuation(command: string): boolean {
  return (/\\+$/.exec(command)?.[0].length ?? 0) % 2 === 1;
}

/**
 * 续行状态机的一步：pending 为空时，command 尾奇反斜杠则暂存（entry 为
 * null，不入史），否则原样入史；pending 非空时先拼接（暂存已去续行反斜杠、
 * 保留尾空格），拼完仍续行则继续暂存。 */
export function acceptCommandWithContinuation(pending: string, command: string): { entry: string | null; pending: string } {
  const joined = pending + command;
  if (endsWithLineContinuation(joined)) return { entry: null, pending: joined.slice(0, -1) };
  return { entry: joined.trim() || null, pending: "" };
}
