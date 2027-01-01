//! 结构守卫：文件体积预算。
//!
//! 为什么需要：`ssh.rs` 已近 1.9 万行、`mcp.rs` 9 千余行，单文件继续膨胀会让
//! review 成本、编译并行度与冲突面失控，而这类退化在 PR 里很难靠肉眼拦住。
//! 这里把「生产源码 ≤ 600 行、测试/规格文件 ≤ 1200 行」变成可执行的检查。
//!
//! 存量债务用冻结白名单过渡：条目值 = 当前行数，**只允许收缩**——文件缩到
//! 预算内或被删除后，条目必须删除，否则测试失败。新增条目等于承认新的单体，
//! 需要在 PR 里说明理由。
//!
//! 白名单从真实文件树生成（失败信息里给出 `路径: 行数`），不要手写行数。
//!
//! 本文件仅在 `#[cfg(test)]` 下编译，不进入 sidecar 运行时，也不引入依赖。

use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};

/// 生产源码预算。
const MAX_SOURCE_LINES: usize = 600;
/// 测试/规格文件预算（用例与断言天然更长）。
const MAX_TEST_LINES: usize = 1_200;

/// 迁移期白名单：相对 `backend/src` 的路径 → 当前允许的行数。
const LINE_ALLOWLIST: &[(&str, usize)] = &[
    // +3：只读工具幂等用例关闭 live app bridge，消除外部连接列表漂移。
    // -300：ssh_multi_exec 移出 MCP 工具面——工具目录/dispatch/handler、
    // join_all 并发助手与相关单测整体删除（能力留在工作台 RPC `ssh/multi-exec`）；
    // 保留一条旧提示词的迁移 redirect 与目录尺寸实测输出。
    // +1：#108 StoredConnection 新增 disable_auto_input 字段，MCP 构造字面量补 false。
    // +1：只读连接 Quick Sudo 的 allow_read_only_sudo 字段（MCP 构造字面量补 false）。
    // +74：#374 终端/文件名编码家族——MCP 裸包车道 helper 增 encoding 参数、
    // 门判定改 is_wire()、upload/download 门注释扩展。
    ("mcp.rs", 9209),
    // +363：只读连接 Quick Sudo 逐条确认——审批态机/拒绝抑制/事件/单测。
    // +23：W02 取消收尾升级——已启动 exec 的 abort 与预启动取消臂统一先逐级
    // SSH signal（HUP→TERM→KILL）再关闭（预启动臂兜「exec 请求已发出未回执」
    // 的启动竞态；PTY 会话 sshd 关闭时已对进程组发信号，保持 EOF+CLOSE）。
    // -1：channel ledger 接线把4处通道打开收口为 open_session_guarded 同线调用。
    // -91：SFTP 切 sudo 卡死修复——sudo 启动标记/命令行/输出流下沉
    // exec/sudo_start.rs，认证阶段看门狗/对话框状态/OTP 推迟下沉
    // exec/sudo_auth_phase.rs；exec.rs 只留 run_to_completion 接线与提示应答循环。
    // -75：会话级持久特权 shell（exec/sudo_shell.rs）——sudo exec 的开启/启动
    // （start_sudo_exec）一并下沉 exec/sudo_start.rs，一次性 exec 与持久 shell
    // 共用同一套认证编排。新文件各 <600 行，按通用预算登记；条目随之收紧。
    // +4：持久 shell 的 key 公布行常与启动标记同块到达——run_to_completion 的
    // 标记早退把同块里标记之后的字节交还调用方（exec/sudo_shell.rs 读 key，
    // key 不再经进程参数传递）。
    // +36：custom 的 SFTP sudo 0700 修复配套（test -x 探测/暂存）与超时尾输出；合并后实测 5104。
    ("exec.rs", 5104),
    // 纯搬移的结果，总量未增、只是换了位置：
    //   B1：内联测试 → ssh/tests.rs（4,470）
    //   B2a：SFTP/monitor 助手 → ssh/{sftp_session,sftp_ops,sftp_helpers,monitor}.rs
    //   B3：传输原语与共享状态 → ssh/{prompt,transport,leases,state,endpoint}.rs
    // 条目随每批搬移收紧（18,457 → 13,929 → 12,829 → 11,787），阻止 ssh.rs 再长回去；
    // ssh/tests.rs 是测试文件，按测试预算（1,200）登记。
    // +16：relay 历史隔离（上传/下载历史不得混入 relay 行）回归用例。
    // -13：小文件上传批次——commit_plan 只再决定 SETSTAT（备份改名改由投机
    // aside 结果在运行时判定），对应用例改写。
    // +43：可续传清单排除 finish 中的任务（runtime 层回归用例）。
    ("ssh/tests.rs", 4591),
    ("connection_import.rs", 4545),
    // +15：#108 disable_auto_input 连接字段（结构体/默认/解析/清单对账表）；
    // 解析用例放在 ssh/hook_gate.rs，不再撑大本文件。
    // +51：allow_read_only_sudo 字段/解析/清单对账/默认关闭用例。
    // +13：#363 serial_baud_custom 字段清单对账 + serial 免 TCP host/port 强校验；合并 custom 后实测 3650。
    ("model.rs", 3650),
    // V2 监控面板：sftp/relay/* 与 ssh/multi-exec 的路由/参数校验/命令门
    // 已尽量下沉到 ssh/host_transfer.rs 与 multi_exec.rs，主分派表仅增两条臂。
    // +1：ssh/multi-exec 路由传入 emitter（逐目标进度事件）。
    // +19：ssh/exec 只读确认参数与 ssh/auto-sudo/decide 决策入口。
    // +64：#363 串口连接表单配置校验与暂存接入 connection/test、connect、protocol 与 disconnect。
    // +16：#361 分块本机落盘 local/save/{start,chunk,finish,cancel} 分派臂与注册表字段。
    // +12：#365 超大目录分页缓存 sftp_list_pages 接入 sftp/list、sudo/listDir 与 filesystem/list。
    // +1：#365 filesystem/list 续页入口（续页先于会话解析，按 connectionId 分页不跨会话）。
    // +4：W03 批量删除——mod delete_plan / mod sudo_remove_many 声明与
    //     sftp/deleteMany、sudo/removeMany 两条单行分派臂（处理逻辑在新文件
    //     backend/src/delete_plan.rs、backend/src/sudo_remove_many.rs、
    //     backend/src/ssh/sftp_delete_many.rs）。
    // +2：mcp_manifest_tests 模块接线（manifest mcp 贡献契约测试，cfg(test)）。
    // +7：#374 ssh/terminal/encodeText 分派臂 + sftp/read 车道注释扩展。
    ("main.rs", 3540),
    ("local_terminal.rs", 2826),
    // +16：W02 任务脚本取消/超时——非 PTY 已启动脚本先逐级 SSH signal 再
    // 关闭（exec_cancel::signal_and_close），PTY 保持 EOF+CLOSE。
    // -1：channel ledger 接线（task/stream 与 task/sftp 通道打开改 helper）。
    ("task_provider.rs", 2724),
    ("triggers.rs", 2229),
    ("serial_xmodem.rs", 2172),
    // +21：#374 sftp_name_encoding 白名单扩 gbk/gb18030 的用例分支。
    // metrics.rs 合并 custom 后实测 1757（内存卡与 ps aux 兜底等）。
    // +183：PR #380 进程采集解析函数与 6 组单测（aux/meta/displayName/topMemory）。
    ("metrics.rs", 1940),
    // +5：#374 车道门 is_wire() 泛化 + encode_display/write_path_bytes
    // 编码参数线程（unique_name_raw_path/raw_push_upload_file 签名）。
    ("sftp_ext.rs", 1895),
    ("telnet_session.rs", 1839),
    ("preferences.rs", 1672),
    ("sftp_raw.rs", 1635),
    ("serial_session.rs", 1574),
    // +8：W02 monitor 停流/watchdog 重开——先逐级 SSH signal 再关闭远端
    // `while` 循环（非 PTY 关闭不通知远端，否则每次重开漏一个通道槽）。
    // +5：channel ledger 接线（监控通道打开/关闭纳入台账守卫）。
    ("monitor.rs", 1529),
    ("mcp_safety.rs", 1509),
    ("vnc_session.rs", 1508),
    ("file_watch.rs", 1344),
    // +8：channel ledger 接线（local/SOCKS5 direct-tcpip 通道打开/关闭/超时拒绝；
    // 打开失败已由 guarded helper 记录，不重复记）。
    ("forward.rs", 1227),
    // +65：#108 会话打开自动键入的证据门——hook 四条隐式路径 + 显式目录跟随
    // 各接一道 ssh/hook_gate.rs 的判定，启动命令/保活/探测按连接开关跳过。
    // +94：终端读循环接入只读 sudo 审批（请求入队/决策消费/失效清理）。
    // +57：#352 终端输出前置合帧（64KiB/8ms）——读循环按批发布，压宿主桥事件率。
    // +13：channel ledger 接线（PTY 通道守卫/传输租约 ledger key/SFTP 守卫槽）。
    // +7：#373 读循环收尾接线 stop_session_forwards——自发断开时随会话
    //     teardown 会话绑定的端口映射（监听口释放/状态落 stopped）。
    // +1：SFTP 切 sudo 卡死修复——会话级权限车道缓存 SessionEntry.sudo_lane
    //     （构造字面量补 None；探测逻辑在 ssh/sudo_lane.rs）。
    // +1：会话级持久特权 shell 槽位 SessionEntry.sudo_shell（构造字面量补 None；
    //     路由在 ssh/sudo_shell_lane.rs、实现在 exec/sudo_shell.rs）。
    ("ssh/open_session.rs", 1128),
    // +2：窗口防重放测试改用每次运行唯一的 entry id（吸收 dbx-plugin-remotex
    //     c7fa9b4；治共享 WINDOW_CODES 缓存按真实墙钟清理导致的并发 flake）。
    ("otp_store.rs", 1031),
    ("rdp/session.rs", 1024),
    ("x11.rs", 1024),
    ("sudo_profiles.rs", 968),
    ("audit_log.rs", 869),
    ("local_editors.rs", 869),
    ("sudo_fs.rs", 851),
    ("agent_terminal.rs", 834),
    ("transfer_compress.rs", 832),
    ("alert_triage.rs", 801),
    ("session_recording.rs", 794),
    ("local_fs.rs", 755),
    ("sftp_copy.rs", 715),
    ("keys.rs", 706),
    // +92：小文件上传收尾流水线（finish_sole_lane：FSYNC/FSTAT/FSETSTAT 一批
    // + await CLOSE，替代 flush + 路径 STAT + 甩手 CLOSE）与 create∥STAT 目标
    // 探测（CommitProbe），单文件上传从 ~6 个往返降到 4。
    // +8：channel ledger 接线（额外 SFTP 车道上台账守卫，随 lane 任务释放）。
    ("ssh/upload_parallel.rs", 700),
    ("docker/rpc.rs", 676),
    ("lzpack.rs", 674),
    // -13：提交序列改由 commit_remote_file_probed 承担（投机 aside ∥ 最终
    // rename 单往返），本文件只做编排。
    // +1：#374 裸包上传 raw_push_upload_file 调用补 encoding 参数。
    ("ssh/upload_finish.rs", 649),
    ("local_downloads.rs", 614),
];

fn count_lines(text: &str) -> usize {
    text.lines().count()
}

/// 测试文件判定：文件名后缀或 `tests/` 目录。
fn is_test_file(rel: &str) -> bool {
    let base = rel.rsplit('/').next().unwrap_or(rel);
    base == "tests.rs"
        || base.ends_with("_tests.rs")
        || base == "test.rs"
        || base.ends_with("_test.rs")
        || base == "test_support.rs"
        || rel.starts_with("tests/")
        || rel.contains("/tests/")
}

fn budget_for(rel: &str) -> usize {
    if is_test_file(rel) {
        MAX_TEST_LINES
    } else {
        MAX_SOURCE_LINES
    }
}

fn collect_rs(dir: &Path, out: &mut Vec<PathBuf>) {
    let entries =
        fs::read_dir(dir).unwrap_or_else(|err| panic!("读取目录 {} 失败: {err}", dir.display()));
    for entry in entries {
        let path = entry.expect("读取目录项").path();
        if path.is_dir() {
            collect_rs(&path, out);
        } else if path.extension().is_some_and(|ext| ext == "rs") {
            out.push(path);
        }
    }
}

/// `backend/src` 下全部 Rust 源码：相对路径（`/` 分隔）→ 文本。
fn load_sources() -> BTreeMap<String, String> {
    let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("src");
    let mut paths = Vec::new();
    collect_rs(&root, &mut paths);
    let mut sources = BTreeMap::new();
    for path in paths {
        let rel = path
            .strip_prefix(&root)
            .expect("源码路径必须位于 backend/src 下")
            .to_string_lossy()
            .replace('\\', "/");
        let text = fs::read_to_string(&path)
            .unwrap_or_else(|err| panic!("读取 {} 失败: {err}", path.display()));
        sources.insert(rel, text);
    }
    sources
}

fn allowlist() -> BTreeMap<String, usize> {
    LINE_ALLOWLIST
        .iter()
        .map(|(rel, lines)| ((*rel).to_string(), *lines))
        .collect()
}

/// 超预算文件 + 陈旧白名单条目。空输入必须返回空结果（自测锁住这一点）。
fn line_violations(
    sources: &BTreeMap<String, String>,
    allow: &BTreeMap<String, usize>,
) -> Vec<String> {
    let mut out = Vec::new();
    for (rel, text) in sources {
        let lines = count_lines(text);
        let limit = allow.get(rel).copied().unwrap_or(budget_for(rel));
        if lines > limit {
            out.push(format!("{rel}: {lines} > {limit}"));
        }
    }
    for (rel, allowed) in allow {
        let budget = budget_for(rel);
        if *allowed <= budget {
            out.push(format!(
                "{rel}: 白名单值 {allowed} 必须大于预算 {budget}（冻结的是超标行数）"
            ));
            continue;
        }
        if let Some(text) = sources.get(rel) {
            let lines = count_lines(text);
            if lines <= budget {
                out.push(format!(
                    "{rel}: 白名单条目已陈旧（{lines} <= 预算 {budget}，允许 {allowed}）——请删除该条目"
                ));
            }
        }
    }
    out
}

/// 白名单指向的文件已不存在（改名/删除后必须删条目）。
fn dead_entries(
    sources: &BTreeMap<String, String>,
    allow: &BTreeMap<String, usize>,
) -> Vec<String> {
    allow
        .keys()
        .filter(|rel| !sources.contains_key(*rel))
        .cloned()
        .collect()
}

/// 失败信息排序后输出，便于和上次失败比对（新增/消失的条目一眼可见）。
fn report(mut violations: Vec<String>) -> String {
    violations.sort();
    violations.join("\n")
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 合成源文件：`lines` 行，每行一个字符。
    fn sources(entries: &[(&str, usize)]) -> BTreeMap<String, String> {
        entries
            .iter()
            .map(|(rel, lines)| ((*rel).to_string(), "x\n".repeat(*lines)))
            .collect()
    }

    fn allow(entries: &[(&str, usize)]) -> BTreeMap<String, usize> {
        entries
            .iter()
            .map(|(rel, lines)| ((*rel).to_string(), *lines))
            .collect()
    }

    #[test]
    fn empty_input_passes() {
        assert!(line_violations(&BTreeMap::new(), &BTreeMap::new()).is_empty());
        assert!(dead_entries(&BTreeMap::new(), &BTreeMap::new()).is_empty());
    }

    #[test]
    fn source_budget_is_enforced() {
        assert!(line_violations(&sources(&[("ok.rs", MAX_SOURCE_LINES)]), &allow(&[])).is_empty());

        let violations =
            line_violations(&sources(&[("big.rs", MAX_SOURCE_LINES + 1)]), &allow(&[]));
        assert_eq!(violations, vec!["big.rs: 601 > 600".to_string()]);
    }

    #[test]
    fn test_budget_is_enforced() {
        for rel in ["rdp/tests.rs", "foo_tests.rs", "test.rs", "test_support.rs"] {
            assert!(
                line_violations(&sources(&[(rel, MAX_TEST_LINES)]), &allow(&[])).is_empty(),
                "{rel} 应适用测试预算"
            );
            let violations = line_violations(&sources(&[(rel, MAX_TEST_LINES + 1)]), &allow(&[]));
            assert_eq!(violations, vec![format!("{rel}: 1201 > 1200")]);
        }
    }

    #[test]
    fn allowlist_entry_covering_current_size_passes() {
        assert!(
            line_violations(&sources(&[("big.rs", 700)]), &allow(&[("big.rs", 700)])).is_empty()
        );
    }

    #[test]
    fn stale_allowlist_entry_is_detected() {
        // 曾经 800 行、现在降到预算内：条目必须删除。
        let violations = line_violations(
            &sources(&[("was_big.rs", MAX_SOURCE_LINES)]),
            &allow(&[("was_big.rs", 800)]),
        );
        assert_eq!(violations.len(), 1);
        assert!(violations[0].contains("陈旧"), "{violations:?}");

        // 仍在预算外（只是变短）不算陈旧，不误报。
        assert!(
            line_violations(&sources(&[("big.rs", 650)]), &allow(&[("big.rs", 800)])).is_empty()
        );
    }

    #[test]
    fn dead_allowlist_entry_is_detected() {
        let dead = dead_entries(&sources(&[("other.rs", 1)]), &allow(&[("gone.rs", 900)]));
        assert_eq!(dead, vec!["gone.rs".to_string()]);
    }

    #[test]
    fn invalid_allowlist_value_is_detected() {
        let violations = line_violations(&sources(&[("x.rs", 550)]), &allow(&[("x.rs", 500)]));
        assert!(
            violations.iter().any(|v| v.contains("必须大于预算")),
            "{violations:?}"
        );
    }

    #[test]
    fn real_tree_is_not_vacuous() {
        let sources = load_sources();
        assert!(sources.len() >= 60, "只扫到 {} 个文件", sources.len());
        assert!(sources.contains_key("main.rs"));
        assert!(sources.contains_key("ssh.rs"));
        assert!(sources.contains_key("rdp/tests.rs"));
    }

    #[test]
    fn real_tree_stays_within_budgets() {
        let sources = load_sources();
        let violations = line_violations(&sources, &allowlist());
        assert!(
            violations.is_empty(),
            "文件体积预算被突破（超预算行数或陈旧条目）：\n{}",
            report(violations)
        );
    }

    #[test]
    fn real_allowlist_is_alive() {
        let sources = load_sources();
        let dead = dead_entries(&sources, &allowlist());
        assert!(
            dead.is_empty(),
            "白名单条目已失效（文件被删/改名），请删除：\n{}",
            report(dead)
        );
    }
}
