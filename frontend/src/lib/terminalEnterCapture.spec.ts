// 回车行兜底采集的纯判定测试：门过滤（空行/整屏程序/传输占用/命令运行中）
// 与回显对照（关回显的凭据输入绝不放行；屏幕含模型行才放行；屏幕不可测放行）
// 及回显提取（issue #169：Tab 补全后的真实命令以屏幕为准）。
// issue #192 增补：键入轨迹模拟（EnterLineTracker）驱动失真回退提取
// （extractDesyncedCommand）——Tab 补全后继续键入 / ↑ 召回后编辑的行，模型
// 与屏幕失配，改以改写前缀锚 + 键入尾巴回显证据从屏幕提取；以及续行合并
// （acceptCommandWithContinuation）。全部为纯终端帧文本模拟，不连 SSH。
// 对应 App.vue trackPendingInput 回车分支 → captureEnterLine 的接线。
import { describe, expect, it } from "vitest";
import {
  EnterLineTracker,
  acceptCommandWithContinuation,
  canCaptureEnterLine,
  echoConfirmsLine,
  endsWithLineContinuation,
  extractDesyncedCommand,
  extractEchoedCommand,
  isLineReplacingControlChar,
  isLineReplacingEscape,
  resolveEnterCommand,
  type EnterCaptureGates,
} from "./terminalEnterCapture";

const openGates: EnterCaptureGates = { alternateActive: false, transferBusy: false, shellCommandActive: false };

describe("canCaptureEnterLine", () => {
  it("accepts a normal typed command at the prompt", () => {
    expect(canCaptureEnterLine("kubectl get pods", openGates)).toBe(true);
  });

  it("rejects blank lines (enter on an empty prompt)", () => {
    expect(canCaptureEnterLine("", openGates)).toBe(false);
    expect(canCaptureEnterLine("   ", openGates)).toBe(false);
  });

  it("rejects alternate-buffer programs (vim/tmux/htop own the enter key)", () => {
    expect(canCaptureEnterLine(":wq", { ...openGates, alternateActive: true })).toBe(false);
  });

  it("rejects while a transfer owns the input stream", () => {
    expect(canCaptureEnterLine("ls", { ...openGates, transferBusy: true })).toBe(false);
  });

  it("rejects while shell integration reports a running command (E..D frames)", () => {
    expect(canCaptureEnterLine("y", { ...openGates, shellCommandActive: true })).toBe(false);
  });
});

describe("echoConfirmsLine", () => {
  it("passes through when the screen is unreadable (conservative fallback)", () => {
    expect(echoConfirmsLine(null, "ls -la")).toBe(true);
  });

  it("accepts when the screen echoes the model line inside the prompt line", () => {
    expect(echoConfirmsLine("user@host:~$ kubectl get pods", "kubectl get pods")).toBe(true);
  });

  it("accepts tab-completion lines: the screen extends the typed prefix", () => {
    expect(echoConfirmsLine("user@host:~$ ls file.txt", "ls ")).toBe(true);
  });

  it("accepts wrapped commands: the logical line collects continuation rows", () => {
    expect(echoConfirmsLine("echo 'long command ' + 'continues here'", "echo 'long command ' + 'continues here'")).toBe(true);
  });

  it("rejects hidden-input prompts (sudo/ssh password never echoes)", () => {
    expect(echoConfirmsLine("[sudo] password for jin:", "MyS3cret!")).toBe(false);
    expect(echoConfirmsLine("jin@host's password:", "hunter2")).toBe(false);
  });

  it("rejects blank model lines even when the screen has text", () => {
    expect(echoConfirmsLine("user@host:~$ ", "")).toBe(false);
  });
});

describe("extractEchoedCommand (issue #169: capture what the shell actually runs)", () => {
  it("returns the completed command, not the typed prefix", () => {
    // 键入 `cd blen` + Tab：模型停在 `cd blen`，屏幕上已是补全结果。
    expect(extractEchoedCommand("user@host:~$ cd blender/", "cd blen")).toBe("cd blender/");
  });

  it("returns the model line as-is when nothing extended it", () => {
    expect(extractEchoedCommand("user@host:~$ kubectl get pods", "kubectl get pods")).toBe("kubectl get pods");
  });

  it("anchors at the first occurrence so prompt text before the command is dropped", () => {
    expect(extractEchoedCommand("user@host:~$ ls file.txt", "ls ")).toBe("ls file.txt");
  });

  it("trims trailing whitespace the completion left before the cursor", () => {
    expect(extractEchoedCommand("user@host:~$ git status  ", "git status")).toBe("git status");
  });

  it("falls back to null when the screen is unreadable (caller keeps the model line)", () => {
    expect(extractEchoedCommand(null, "ls -la")).toBeNull();
  });

  it("falls back to null on blank model lines", () => {
    expect(extractEchoedCommand("user@host:~$ ", "")).toBeNull();
    expect(extractEchoedCommand("user@host:~$ ", "   ")).toBeNull();
  });

  it("defensively returns null when the line is not on the screen (gate should have rejected)", () => {
    expect(extractEchoedCommand("user@host:~$ something else", "kubectl get pods")).toBeNull();
  });
});

// —— issue #192：失真回退采集（键入轨迹模拟）——tracker 按真实键入顺序喂
// 字符 / Tab（\t）/ ↑ 召回（ESC 块），屏幕行文本模拟回显帧；断言从屏幕提取
// 的命令就是 shell 实际执行的那条。
describe("extractDesyncedCommand (issue #192: capture after the model desyncs)", () => {
  /** 轨迹辅助：模拟逐字符键入（\t = Tab 改写事件，up 场景直接调 noteRewrite）。
   *  模型与 App.vue trackPendingInput 同语义：Tab 不进模型（补全插入段丢失），
   *  可见字符照常追加并喂给回显证据。 */
  function typeSequence(tracker: EnterLineTracker, sequence: string) {
    let model = "";
    for (const character of sequence) {
      if (character === "\t") tracker.noteRewrite(model);
      else {
        model += character;
        tracker.notePrintable(character);
      }
    }
  }

  it("captures `sh deploy.sh` typed as `sh dep` + Tab + args (sh script entry command)", () => {
    const tracker = new EnterLineTracker();
    // 键入 sh dep → Tab 补全为 sh deploy.sh → 继续键入参数 → 回车。模型把
    // Tab 插入段丢了（"sh dep --check"），屏幕是真实命令行。
    typeSequence(tracker, "sh dep\t --check");
    const echo = "user@host:~$ sh deploy.sh --check";
    expect(echoConfirmsLine(echo, "sh dep --check")).toBe(false);
    expect(extractDesyncedCommand(echo, tracker.snapshot())).toBe("sh deploy.sh --check");
  });

  it("captures a cp with two Tab-completed paths (the reported miss)", () => {
    const tracker = new EnterLineTracker();
    // 键入 cp ~/Des → Tab（→~/Desktop/）→ re → Tab（→report.txt）→ 空格
    // ~/Doc → Tab（→~/Documents/）→ b → Enter。模型把每段补全插入都丢了。
    typeSequence(tracker, "cp ~/Des\tre\t ~/Doc\tb");
    const echo = "user@host:~$ cp ~/Desktop/report.txt ~/Documents/b";
    expect(echoConfirmsLine(echo, "cp ~/Desre ~/Docb")).toBe(false);
    expect(extractDesyncedCommand(echo, tracker.snapshot())).toBe("cp ~/Desktop/report.txt ~/Documents/b");
  });

  it("captures a mv whose middle argument was Tab-completed", () => {
    const tracker = new EnterLineTracker();
    typeSequence(tracker, "mv logs\t app\tx");
    const echo = "user@host:~$ mv logs/archive.tar.gz app/x";
    expect(extractDesyncedCommand(echo, tracker.snapshot())).toBe("mv logs/archive.tar.gz app/x");
  });

  it("captures an edited recall: ↑ then append arguments (no prefix anchor, proof only)", () => {
    const tracker = new EnterLineTracker();
    tracker.noteRewrite(""); // ↑ 召回：模型空，readline 改写整行
    typeSequence(tracker, " --dry-run");
    const echo = "user@host:~$ sh deploy.sh --dry-run";
    expect(extractDesyncedCommand(echo, tracker.snapshot())).toBe("sh deploy.sh --dry-run");
  });

  it("rejects a bare ↑ recall pressed straight into Enter (no typed proof, prefer missing)", () => {
    const tracker = new EnterLineTracker();
    tracker.noteRewrite("");
    expect(extractDesyncedCommand("user@host:~$ sh deploy.sh", tracker.snapshot())).toBeNull();
  });

  it("never captures hidden-input credentials: the typed proof never echoes", () => {
    const tracker = new EnterLineTracker();
    typeSequence(tracker, "hunter2!");
    expect(extractDesyncedCommand("[sudo] password for jin:", tracker.snapshot())).toBeNull();
    expect(extractDesyncedCommand("jin@host's password:", tracker.snapshot())).toBeNull();
  });

  it("rejects readline reverse-search UI lines even when the proof is on screen", () => {
    const tracker = new EnterLineTracker();
    // Ctrl+R（未认领控制字节 → 改写事件）后键入的搜索词回显在搜索 UI 行里，
    // 形态不是命令——拒绝，绝不把 "(reverse-i-search)`cp': cp a b" 入史。
    tracker.noteRewrite("");
    typeSequence(tracker, "cp");
    expect(extractDesyncedCommand("(reverse-i-search)`cp': cp a b", tracker.snapshot())).toBeNull();
  });

  it("rejects selection/auth prompt shapes even when the proof happens to be on screen", () => {
    const tracker = new EnterLineTracker();
    typeSequence(tracker, "y");
    // 宝塔式菜单行回显了键入，但形态是选择提示——不是命令，不入史。
    expect(extractDesyncedCommand("请选择操作 (y/n): y", tracker.snapshot())).toBeNull();
    typeSequence(tracker, "123456");
    expect(extractDesyncedCommand("请输入验证码: 123456", tracker.snapshot())).toBeNull();
  });

  it("rejects when the screen is unreadable (no evidence at all on the fallback path)", () => {
    const tracker = new EnterLineTracker();
    typeSequence(tracker, "cp a\tb");
    expect(extractDesyncedCommand(null, tracker.snapshot())).toBeNull();
  });

  it("keeps venv-style prompts intact: the last prompt delimiter wins over '(venv) '", () => {
    const tracker = new EnterLineTracker();
    typeSequence(tracker, "pytest -k s\t_and_fast");
    const echo = "(venv) user@host:~$ pytest -k slow_and_fast";
    expect(extractDesyncedCommand(echo, tracker.snapshot())).toBe("pytest -k slow_and_fast");
  });

  it("anchors at the typed prefix so redirects typed before Tab stay inside the command", () => {
    const tracker = new EnterLineTracker();
    typeSequence(tracker, "ls > ou\ttput.txt");
    const echo = "user@host:~$ ls > output.txt";
    expect(extractDesyncedCommand(echo, tracker.snapshot())).toBe("ls > output.txt");
  });
});

// —— W09 移植（RX dbae153f）：↑/↓ 召回编辑不丢前半截 + 关回显/提示行应答不入史。
describe("recall edit keeps the full command (no prompt-delimiter truncation)", () => {
  function typeSequence(tracker: EnterLineTracker, sequence: string) {
    let model = "";
    for (const character of sequence) {
      if (character === "\t") tracker.noteRewrite(model);
      else {
        model += character;
        tracker.notePrintable(character);
      }
    }
  }

  it("keeps the part before a redirect when a recalled command gets arguments appended (↑ then type)", () => {
    const tracker = new EnterLineTracker();
    tracker.noteRewrite(""); // ↑ 召回 `ls > output.txt`，模型仍为空
    typeSequence(tracker, " --verbose");
    const echo = "user@host:~$ ls > output.txt --verbose";
    // 回归：取最后一个定界符会把 `> ` 当提示符尾巴，入史成 `output.txt --verbose`。
    expect(extractDesyncedCommand(echo, tracker.snapshot())).toBe("ls > output.txt --verbose");
  });

  it("keeps a recalled command containing a `$ ` variable intact", () => {
    const tracker = new EnterLineTracker();
    tracker.noteRewrite("");
    typeSequence(tracker, " a");
    const echo = "user@host:~$ echo $ a";
    expect(extractDesyncedCommand(echo, tracker.snapshot())).toBe("echo $ a");
  });

  it("ignores a stale typed prefix that only appears inside the recalled command", () => {
    const tracker = new EnterLineTracker();
    // 先敲 `ps`，再 ↑ 召回 `docker ps`（模型停在 `ps`），追加 ` -a`：`ps` 在
    // 命令中间的同形子串不能当命令起点锚。
    typeSequence(tracker, "ps");
    tracker.noteRewrite("ps");
    typeSequence(tracker, " -a");
    const echo = "user@host:~$ docker ps -a";
    expect(extractDesyncedCommand(echo, tracker.snapshot())).toBe("docker ps -a");
  });

  it("strips a prompt that itself ends with several delimiters", () => {
    const tracker = new EnterLineTracker();
    tracker.noteRewrite("");
    typeSequence(tracker, " --check");
    const echo = "user@host:~> $ sh deploy.sh --check";
    expect(extractDesyncedCommand(echo, tracker.snapshot())).toBe("sh deploy.sh --check");
  });

  it("keeps space-separated prompts (powerlevel10k style) out of the command", () => {
    const tracker = new EnterLineTracker();
    tracker.noteRewrite("");
    typeSequence(tracker, " --check");
    const echo = "~/repo main % ls > out.txt --check";
    expect(extractDesyncedCommand(echo, tracker.snapshot())).toBe("ls > out.txt --check");
  });

  it("uses a prefix that starts before the command-body delimiter on a delimiter-less prompt", () => {
    const tracker = new EnterLineTracker();
    // `❯ ` 提示符、Tab 补全，模型前缀 `ls > ou` 位于命令体内的 `> ` 之前：
    // 前缀位置本身就是命令起点（唯一可信证据）。
    typeSequence(tracker, "ls > ou\ttput.txt --check");
    const echo = "❯ ls > output.txt --check";
    expect(extractDesyncedCommand(echo, tracker.snapshot())).toBe("ls > output.txt --check");
  });

  it("captures a recall edit on a glyph prompt even without a command-body delimiter", () => {
    const tracker = new EnterLineTracker();
    tracker.noteRewrite("");
    typeSequence(tracker, " --dry-run");
    // 字形提示符 `❯ ` 本身是定界符候选：即使命令体没有 `> `/`$ `，也能确定
    // 提示符终点并提取完整命令（不把 `❯ ` 写进历史）。
    expect(extractDesyncedCommand("❯ sh deploy.sh --dry-run", tracker.snapshot())).toBe("sh deploy.sh --dry-run");
  });
});

describe("extractEchoedCommand prompt-boundary anchoring", () => {
  it("prefers the prompt boundary over an identical string inside the prompt", () => {
    expect(extractEchoedCommand("/srv/deploy.sh$ deploy.sh", "deploy.sh")).toBe("deploy.sh");
  });
});

describe("resolveEnterCommand (回车采集判定)", () => {
  function trackerAfter(recall: string | null, typed: string): EnterLineTracker {
    const tracker = new EnterLineTracker();
    if (recall !== null) tracker.noteRewrite(recall, { lineReplaced: true });
    for (const character of typed) tracker.notePrintable(character);
    return tracker;
  }

  it("recall + append arguments with a redirect keeps the whole command (the reported field loss)", () => {
    const tracker = trackerAfter("", " --verbose");
    // 真实路径的关键：模型行 `" --verbose"` 是屏幕子串，主路径会直接锚到参数上。
    expect(echoConfirmsLine("user@host:~$ ls > output.txt --verbose", " --verbose")).toBe(true);
    expect(
      resolveEnterCommand("user@host:~$ ls > output.txt --verbose", " --verbose", tracker.snapshot(), tracker.hasRewrite(), tracker.hasLineReplaced()),
    ).toBe("ls > output.txt --verbose");
  });

  it("recall + append arguments without rewrites in the command", () => {
    const tracker = trackerAfter("", " --dry-run");
    expect(
      resolveEnterCommand("user@host:~$ sh deploy.sh --dry-run", " --dry-run", tracker.snapshot(), tracker.hasRewrite(), tracker.hasLineReplaced()),
    ).toBe("sh deploy.sh --dry-run");
  });

  it("Tab completion (with or without trailing typing) still captures the completed command", () => {
    const append = trackerAfter("sh dep", " --check");
    expect(
      resolveEnterCommand("user@host:~$ sh deploy.sh --check", "sh dep --check", append.snapshot(), append.hasRewrite(), append.hasLineReplaced()),
    ).toBe("sh deploy.sh --check");
    // Tab 后立即回车：无 proof 证据，回落主路径的前缀锚（#169 行为）。
    const immediate = trackerAfter("cd blen", "");
    expect(
      resolveEnterCommand("user@host:~$ cd blender/", "cd blen", immediate.snapshot(), immediate.hasRewrite(), immediate.hasLineReplaced()),
    ).toBe("cd blender/");
  });

  it("plain typing keeps the model line as-is", () => {
    const tracker = new EnterLineTracker();
    expect(resolveEnterCommand("user@host:~$ ls -la", "ls -la", tracker.snapshot(), tracker.hasRewrite(), tracker.hasLineReplaced())).toBe("ls -la");
  });

  it("a cursor-only rewrite on a prompt without delimiters keeps the full accurate model (no truncation)", () => {
    // starship 默认 `❯ ` 提示符 + 命令内含 `> `：按 End 只是光标移动，模型行
    // 仍准确；不能在命令体内的 `> ` 处起锚把 `ls ` 裁掉。
    const tracker = trackerAfter("ls > out.txt", " -v");
    expect(
      resolveEnterCommand("❯ ls > out.txt -v", "ls > out.txt -v", tracker.snapshot(), tracker.hasRewrite(), tracker.hasLineReplaced()),
    ).toBe("ls > out.txt -v");
  });

  it("keeps the part before an in-command redirect when a stale prefix was recalled (prefix anchor)", () => {
    const tracker = trackerAfter("out", " --verbose");
    expect(
      resolveEnterCommand("user@host:~$ ls > out.txt --verbose", "out --verbose", tracker.snapshot(), tracker.hasRewrite(), tracker.hasLineReplaced()),
    ).toBe("ls > out.txt --verbose");
  });

  it("does not reject legitimate commands that merely contain prompt-like tokens", () => {
    const tracker = new EnterLineTracker();
    const resolve = (echo: string, model: string) =>
      resolveEnterCommand(echo, model, tracker.snapshot(), tracker.hasRewrite(), tracker.hasLineReplaced());
    expect(resolve("user@host:~$ grep '[n]ginx' access.log", "grep '[n]ginx' access.log")).toBe("grep '[n]ginx' access.log");
    expect(resolve("user@host:~$ echo password:", "echo password:")).toBe("echo password:");
    expect(resolve("❯ grep '[n]ginx' access.log", "grep '[n]ginx' access.log")).toBe("grep '[n]ginx' access.log");
    expect(resolve("❯ echo password:", "echo password:")).toBe("echo password:");
  });

  it("does not record a short password just because it appears in the prompt text", () => {
    const tracker = new EnterLineTracker();
    // 密码 `a` 出现在 `password` 里；提示行以冒号收尾 → 形态闸拒采。
    expect(resolveEnterCommand("[sudo] password for jin:", "a", tracker.snapshot(), tracker.hasRewrite(), tracker.hasLineReplaced())).toBeNull();
  });

  it("does not record readline reverse-search UI lines", () => {
    const tracker = new EnterLineTracker();
    expect(resolveEnterCommand("(reverse-i-search)`cp': cp a b", "cp", tracker.snapshot(), tracker.hasRewrite(), tracker.hasLineReplaced())).toBeNull();
  });

  it("rejects a stale prefix that happens to match inside the command after a redirect (no proof)", () => {
    // 输入 out 后 ↑ 召回 `ls > out.txt` 直接回车：模型停在 out，`out` 恰好是
    // `> ` 之后内容的开头——不能从命令中段起锚把 `ls > ` 裁掉。
    expect(resolveEnterCommand("user@host:~$ ls > out.txt", "out", { prefix: "out", proof: "" }, true, true)).toBeNull();
  });

  it("captures a recall edit when the prompt cwd contains spaces", () => {
    const tracker = trackerAfter("", " --verbose");
    expect(
      resolveEnterCommand("user@host:~/my dir$ ls > out.txt --verbose", " --verbose", tracker.snapshot(), tracker.hasRewrite(), tracker.hasLineReplaced()),
    ).toBe("ls > out.txt --verbose");
  });

  it("rejects a stale prefix on a delimiter-less prompt when the line was replaced", () => {
    // `❯ docker ps -a` + 旧前缀 `ps`：没有任何边界能证明 `ps` 是命令开头。
    expect(resolveEnterCommand("❯ docker ps -a", "ps", { prefix: "ps", proof: "" }, true, true)).toBeNull();
    // `❯ ls > out.txt` + 旧前缀 `out`：`> ` 属于命令体重定向，也不能起锚。
    expect(resolveEnterCommand("❯ ls > out.txt", "out", { prefix: "out", proof: "" }, true, true)).toBeNull();
  });

  it("rejects answers after program prompts that use `>` / `?` separators", () => {
    const tracker = new EnterLineTracker();
    const resolve = (echo: string, model: string) =>
      resolveEnterCommand(echo, model, tracker.snapshot(), tracker.hasRewrite(), tracker.hasLineReplaced());
    expect(resolve("Verification code > 123456", "123456")).toBeNull();
    expect(resolve("OTP > 123456", "123456")).toBeNull();
    expect(resolve("TOTP > 123456", "123456")).toBeNull();
    expect(resolve("Google Authenticator code: 123456", "123456")).toBeNull();
    expect(resolve("Passcode: 1234", "1234")).toBeNull();
    expect(resolve("PIN: 1234", "1234")).toBeNull();
    expect(resolve("Security code > 123456", "123456")).toBeNull();
    expect(resolve("Please enter token: 123456", "123456")).toBeNull();
    expect(resolve("Token: 123456", "123456")).toBeNull();
    expect(resolve("Proceed? (y/n) > y", "y")).toBeNull();
    expect(resolve("Are you sure? (y) y", "y")).toBeNull();
    expect(resolve("Continue? [y/N]: y", "y")).toBeNull();
    expect(resolve("Continue connecting (yes/no/[fingerprint])? yes", "yes")).toBeNull();
    // 关回显的 read -s 提示：键入的密码不进回显，只靠提示前缀拦截。
    expect(resolve("Enter password > ", "password")).toBeNull();
    // 应答后带尾空格也不能漏判。
    expect(resolve("请输入验证码: 123456 ", "123456 ")).toBeNull();
    // 选项/确认提示（Choose account > 2、Proceed? > y）同样拦截。
    expect(resolve("Choose account > 2", "2")).toBeNull();
    expect(resolve("Select an option > 3", "3")).toBeNull();
    expect(resolve("Proceed? > y", "y")).toBeNull();
  });

  it("does not reject a standard shell prompt whose cwd contains credential keywords", () => {
    // 路径词 secret/token/pin 是指令目录名，不是凭据询问；标准 user@host:path$
    // 与 [user@host ~]# 形态直接放行。
    const tracker = new EnterLineTracker();
    const resolve = (echo: string, model: string) =>
      resolveEnterCommand(echo, model, tracker.snapshot(), tracker.hasRewrite(), tracker.hasLineReplaced());
    expect(resolve("user@host:~/secret/token/pin$ ls", "ls")).toBe("ls");
    expect(resolve("[user@host ~/secret/token/pin]# ls", "ls")).toBe("ls");
  });

  it("keeps an in-command lone `#` inside the command on glyph prompts", () => {
    const tracker = trackerAfter("", " --amend");
    // `❯ ` 是提示符定界符候选，`# ` 是 commit message 的一部分；不能从 `# `
    // 起锚裁掉前半截，提取完整命令。
    expect(
      resolveEnterCommand('❯ git commit -m "fix bug # 42" --amend', " --amend", tracker.snapshot(), tracker.hasRewrite(), tracker.hasLineReplaced()),
    ).toBe('git commit -m "fix bug # 42" --amend');
  });

  it("captures a recall edit on a glyph prompt end-to-end", () => {
    // `❯ ` 是定界符候选，extractDesyncedCommand 提取完整命令；不能只记 `--dry-run`。
    expect(resolveEnterCommand("❯ sh deploy.sh --dry-run", " --dry-run", { prefix: "", proof: " --dry-run" }, true, true)).toBe("sh deploy.sh --dry-run");
  });

  it("still captures Tab completion on a delimiter-less prompt (model anchored at the command start)", () => {
    expect(resolveEnterCommand("❯ cd blender/", "cd blen", { prefix: "cd blen", proof: "" }, true, false)).toBe("cd blender/");
  });

  it("does not treat a `>> $file` gap as a prompt tail", () => {
    // `>> ` 也匹配 `> ` 定界符；间隙里必须含真正的提示符终止符（$/#!/%）才可信。
    expect(resolveEnterCommand("user@host:~$ >> $file", "$file", { prefix: "$file", proof: "" }, true, true)).toBeNull();
  });

  it("rejects answers typed after a `> ` program prompt (OTP/password)", () => {
    const tracker = new EnterLineTracker();
    expect(resolveEnterCommand("Enter verification code > 123456", "123456", tracker.snapshot(), tracker.hasRewrite(), tracker.hasLineReplaced())).toBeNull();
    expect(resolveEnterCommand("Enter password > hunter2", "hunter2", tracker.snapshot(), tracker.hasRewrite(), tracker.hasLineReplaced())).toBeNull();
  });

  it("does not record answers typed into y/n or OTP prompts", () => {
    const tracker = new EnterLineTracker();
    expect(resolveEnterCommand("Please confirm (y/n): n", "n", tracker.snapshot(), tracker.hasRewrite(), tracker.hasLineReplaced())).toBeNull();
    expect(resolveEnterCommand("请输入验证码: 123456", "123456", tracker.snapshot(), tracker.hasRewrite(), tracker.hasLineReplaced())).toBeNull();
  });

  it("a bare ↑ recall straight into Enter is still not captured", () => {
    const tracker = trackerAfter("", "");
    expect(resolveEnterCommand("user@host:~$ sh deploy.sh", "", tracker.snapshot(), tracker.hasRewrite(), tracker.hasLineReplaced())).toBeNull();
  });

  it("never captures hidden-input credentials on either path", () => {
    // 无改写轨迹：主路径因屏幕不含键入而拒采。
    const plain = new EnterLineTracker();
    expect(resolveEnterCommand("[sudo] password for jin:", "hunter2", plain.snapshot(), plain.hasRewrite(), plain.hasLineReplaced())).toBeNull();
    // 有改写轨迹：失真回退的 proof 证据不在屏幕上，同样拒采。
    const recalled = trackerAfter("", "hunter2");
    expect(resolveEnterCommand("jin@host's password:", "hunter2", recalled.snapshot(), recalled.hasRewrite(), recalled.hasLineReplaced())).toBeNull();
  });
});

describe("line-replacing input classification (trackPendingInput 接线)", () => {
  it("classifies history recall / yank escape sequences as line replacements", () => {
    expect(isLineReplacingEscape("\u001b[A")).toBe(true);
    expect(isLineReplacingEscape("\u001bOB")).toBe(true);
    expect(isLineReplacingEscape("\u001b.")).toBe(true);
    // 光标移动 / Home / End 只挪光标，行内容不变。
    expect(isLineReplacingEscape("\u001b[C")).toBe(false);
    expect(isLineReplacingEscape("\u001b[H")).toBe(false);
    expect(isLineReplacingEscape("\u001b[1~")).toBe(false);
  });

  it("classifies history recall / edit control bytes as line replacements", () => {
    for (const character of ["\u0010", "\u000e", "\u0012", "\u0013", "\u000b", "\u0004", "\u0019", "\u0014", "\u001f", "\u0018"]) {
      expect(isLineReplacingControlChar(character)).toBe(true);
    }
    // Ctrl+A/E/B/F/L 只移动光标或清屏。
    for (const character of ["\u0001", "\u0005", "\u0002", "\u0006", "\u000c"]) {
      expect(isLineReplacingControlChar(character)).toBe(false);
    }
  });
});

// —— issue #192：反斜杠续行合并 ——与远端历史文件导入 parseShellHistoryText
// 同语义：尾奇数反斜杠 = 续行暂存，下一行回车拼接成一条入史。
describe("acceptCommandWithContinuation (issue #192: multi-line commands)", () => {
  it("stashes a trailing-continuation line instead of recording a fragment", () => {
    expect(acceptCommandWithContinuation("", "cp a \\")).toEqual({ entry: null, pending: "cp a " });
  });

  it("joins the continuation into one entry", () => {
    expect(acceptCommandWithContinuation("cp a ", "b")).toEqual({ entry: "cp a b", pending: "" });
  });

  it("chains three physical lines into one command", () => {
    const first = acceptCommandWithContinuation("", "echo one \\");
    expect(first.entry).toBeNull();
    const second = acceptCommandWithContinuation(first.pending, "two \\");
    expect(second.entry).toBeNull();
    const third = acceptCommandWithContinuation(second.pending, "three");
    expect(third).toEqual({ entry: "echo one two three", pending: "" });
  });

  it("records even trailing backslashes verbatim (literal escape, not continuation)", () => {
    expect(endsWithLineContinuation("echo path\\\\")).toBe(false);
    expect(acceptCommandWithContinuation("", "echo path\\\\")).toEqual({ entry: "echo path\\\\", pending: "" });
  });
});
