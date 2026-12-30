//! `sftp/extract` 与 `sftp/extract/probe`：带心跳进度、无进展判停与失败清理的
//! 远端解包编排。远端脚本与行协议见 [`crate::sftp_tar_job`]。
//!
//! 超时模型（取代旧的「固定 120 s 总时长」）：
//! - **无进展**才判停：远端心跳带「已读归档字节数」，连续 `stall` 秒不前进才
//!   取消作业。慢盘/大 gzip 归档只要在前进就不会被误杀，总时长不设上限；
//! - 服务器没有 /proc（pos 未知）时退化为随归档大小放宽的总预算；
//! - 心跳本身消失（`HEARTBEAT_LOST_SECS`）= 链路失联，由 exec 的空闲超时兜底。

use std::collections::HashSet;
use std::time::{Duration, Instant};

use dbx_plugin_sdk::PluginEmitter;
use serde_json::{json, Value};
use uuid::Uuid;

use crate::exec::{ExecWatch, SUDO_PASSWORD_PROMPT};
use crate::model::normalize_remote_path;
use crate::sftp_ext::{contains_unsafe_members, tar_z_flag, unique_top_level_entries};
use crate::sftp_tar_job::{
    build_extract_command, build_list_command, build_probe_command, is_safe_stage_id,
    is_stageable_entry, parse_line, JobLine, LineBuffer, TarProbe,
};
use crate::ssh::SshRuntime;

/// 远端心跳全无（stdout 空闲）的上限：exec 空闲超时。心跳 ~2 s 一次。
const HEARTBEAT_LOST_SECS: u64 = 60;
/// 归档读位置连续不前进的默认判停时长。
pub(crate) const DEFAULT_STALL_SECS: u64 = 120;
/// 可调范围（`stallTimeoutSecs` 参数）。
const MIN_STALL_SECS: u64 = 5;
const MAX_STALL_SECS: u64 = 3600;
/// 无 /proc 的服务器：总预算 = 基础 + 归档大小 / 保守速率，封顶。
const BLIND_BASE_SECS: u64 = 300;
const BLIND_MIN_BYTES_PER_SEC: u64 = 2 * 1024 * 1024;
const BLIND_MAX_SECS: u64 = 4 * 3600;
const BLIND_UNKNOWN_SIZE_SECS: u64 = 3600;
/// 暂存进位的条目数/参数体积上限。条目数的主因是耗时：进位是逐条 `mv`（每条
/// 一次 fork+exec，macOS 上约 4 ms），实测 203 个顶层条目的归档进位要 ~0.8 s；
/// 超过上限退回直接解包（整包车道通常只有 1~几个顶层目录）。体积受 ARG_MAX 约束。
const MAX_STAGE_ENTRIES: usize = 32;
const MAX_STAGE_ARG_BYTES: usize = 32 * 1024;
/// 保留的诊断行数。
const MAX_DIAG_LINES: usize = 20;

/// 无进展/总预算判停。时钟由调用方传入，便于确定性单测。
pub(crate) struct Watchdog {
    stall: Duration,
    blind_budget: Duration,
    started: Instant,
    last_progress: Instant,
    last_pos: Option<u64>,
    /// 见过带 pos 的心跳 = 服务器有 /proc。
    progress_known: bool,
    seen_beat: bool,
}

impl Watchdog {
    pub(crate) fn new(stall: Duration, archive_size: Option<u64>, now: Instant) -> Self {
        Self {
            stall,
            blind_budget: blind_budget(archive_size),
            started: now,
            last_progress: now,
            last_pos: None,
            progress_known: false,
            seen_beat: false,
        }
    }

    pub(crate) fn on_beat(&mut self, pos: Option<u64>, now: Instant) {
        self.seen_beat = true;
        match pos {
            Some(pos) => {
                self.progress_known = true;
                if self.last_pos != Some(pos) {
                    self.last_pos = Some(pos);
                    self.last_progress = now;
                }
            }
            None => {
                // 失去 pos（不应发生）按未知处理，不重置计时。
            }
        }
    }

    /// 阶段切换（模式确定、进入收尾）算一次进展。
    pub(crate) fn on_phase(&mut self, now: Instant) {
        self.last_progress = now;
    }

    /// 超限则给出人话原因。
    pub(crate) fn verdict(&self, now: Instant) -> Option<String> {
        if self.progress_known {
            let idle = now.saturating_duration_since(self.last_progress);
            if idle > self.stall {
                return Some(format!(
                    "no progress for {}s (archive read position stuck at {} bytes)",
                    idle.as_secs(),
                    self.last_pos.unwrap_or(0)
                ));
            }
        } else if self.seen_beat {
            let elapsed = now.saturating_duration_since(self.started);
            if elapsed > self.blind_budget {
                return Some(format!(
                    "exceeded the {}s budget (this server exposes no /proc, progress is unknown)",
                    self.blind_budget.as_secs()
                ));
            }
        }
        None
    }

    pub(crate) fn progress_known(&self) -> bool {
        self.progress_known
    }
}

/// 无 /proc 时的总预算。
pub(crate) fn blind_budget(archive_size: Option<u64>) -> Duration {
    let secs = match archive_size {
        Some(size) => (BLIND_BASE_SECS + size / BLIND_MIN_BYTES_PER_SEC).min(BLIND_MAX_SECS),
        None => BLIND_UNKNOWN_SIZE_SECS,
    };
    Duration::from_secs(secs)
}

/// 作业如何结束。
#[derive(Debug, PartialEq, Eq)]
pub(crate) enum Abort {
    /// 我方看门狗判停（原因）。
    Stalled(String),
    /// 外部 `ssh/exec/cancel`。
    Cancelled,
    /// 传输层错误（断连、心跳失联、sudo 认证失败……）。
    Transport(String),
}

pub(crate) struct JobEnd {
    /// 脚本自己的 `X <code> [说明]`；缺失 = 没跑完。
    pub exit: Option<(i32, String)>,
    pub diag: Vec<String>,
    pub abort: Option<Abort>,
}

fn strip_pty_prompt(mut line: &str) -> &str {
    while let Some(rest) = line.strip_prefix(SUDO_PASSWORD_PROMPT) {
        line = rest;
    }
    line
}

/// 在会话上跑一个远端作业：流式解析行协议、周期性检查看门狗、把进度回调给
/// `on_line`。看门狗判停与外部取消都走 `cancel_exec`（优雅关 channel，远端
/// 脚本在下一次心跳时察觉管道断开并自行杀 tar、清理暂存）。
pub(crate) async fn run_job<F>(
    runtime: &SshRuntime,
    session_id: &str,
    sudo: bool,
    exec_id: &str,
    command: &str,
    mut watchdog: Watchdog,
    mut on_line: F,
) -> JobEnd
where
    F: FnMut(&JobLine, &Watchdog),
{
    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel::<Vec<u8>>();
    let exec = runtime.exec_watched(
        session_id,
        exec_id,
        command,
        sudo,
        HEARTBEAT_LOST_SECS,
        ExecWatch::new(tx),
    );
    tokio::pin!(exec);
    let mut buffer = LineBuffer::default();
    let mut end = JobEnd {
        exit: None,
        diag: Vec::with_capacity(MAX_DIAG_LINES),
        abort: None,
    };
    let mut stalled: Option<String> = None;
    let mut ticker = tokio::time::interval(Duration::from_secs(1));
    ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);

    let mut handle_chunk =
        |chunk: &[u8], watchdog: &mut Watchdog, end: &mut JobEnd, on_line: &mut F| {
            for raw in buffer.push(chunk) {
                let parsed = parse_line(strip_pty_prompt(&raw));
                match &parsed {
                    JobLine::Beat(pos) => watchdog.on_beat(*pos, Instant::now()),
                    JobLine::Mode(_) | JobLine::Finalizing => watchdog.on_phase(Instant::now()),
                    JobLine::Diag(text) => {
                        if end.diag.len() >= MAX_DIAG_LINES {
                            end.diag.remove(0);
                        }
                        end.diag.push(text.clone());
                    }
                    JobLine::Exit(code, message) => end.exit = Some((*code, message.clone())),
                    _ => {}
                }
                on_line(&parsed, watchdog);
            }
        };

    let result = loop {
        tokio::select! {
            biased;
            result = &mut exec => break result,
            Some(chunk) = rx.recv() => handle_chunk(&chunk, &mut watchdog, &mut end, &mut on_line),
            _ = ticker.tick() => {
                if stalled.is_none() {
                    if let Some(reason) = watchdog.verdict(Instant::now()) {
                        stalled = Some(reason);
                        // 看门狗取消：exec 随后以「已取消」返回，下面按 stalled 归因。
                        let _ = runtime.cancel_exec(exec_id);
                    }
                }
            }
        }
    };
    // exec 已结束（tx 随之释放）：把还在队列里的输出处理完。
    while let Ok(chunk) = rx.try_recv() {
        handle_chunk(&chunk, &mut watchdog, &mut end, &mut on_line);
    }
    if let Err(error) = result {
        end.abort = Some(match stalled {
            Some(reason) => Abort::Stalled(reason),
            None if error == crate::exec::EXEC_CANCELLED_MESSAGE => Abort::Cancelled,
            None => Abort::Transport(error),
        });
    } else if end.exit.is_none() {
        end.abort = Some(match stalled {
            Some(reason) => Abort::Stalled(reason),
            None => Abort::Transport(
                "remote job ended without reporting a status (connection closed or process killed)"
                    .to_string(),
            ),
        });
    }
    end
}

fn diag_text(diag: &[String]) -> String {
    diag.join("; ")
}

/// 把作业终态翻成面向用户的错误（成功返回 None）。
pub(crate) fn failure_message(
    operation: &str,
    end: &JobEnd,
    archive: &str,
    direct_mode: bool,
) -> Option<String> {
    match (&end.abort, &end.exit) {
        (Some(Abort::Cancelled), _) => Some(format!("{operation} cancelled")),
        (Some(Abort::Stalled(reason)), _) => Some(format!(
            "{operation} stalled: {reason}. The remote tar was stopped{} The archive is kept at {archive}; retry the extraction.",
            if direct_mode {
                "; files already unpacked into the destination were left in place (a retry overwrites them)."
            } else {
                " and its staging directory is removed (nothing was written into the destination)."
            }
        )),
        (Some(Abort::Transport(error)), _) => Some(format!(
            "{operation} interrupted: {error}. The remote job stops itself within seconds if the server noticed the disconnect (staging is then removed), otherwise it completes in the background. The archive is kept at {archive}; retry the extraction after reconnecting."
        )),
        (None, Some((0, _))) => None,
        (None, Some((code, message))) => {
            let detail = if diag_text(&end.diag).is_empty() {
                message.clone()
            } else {
                diag_text(&end.diag)
            };
            Some(format!("{operation} exited with status {code}: {detail}"))
        }
        (None, None) => Some(format!("{operation} ended without a status")),
    }
}

/// 暂存 id：uuid simple（32 位十六进制）。
fn new_stage_id() -> String {
    Uuid::new_v4().simple().to_string()
}

/// 是否走暂存进位：条目都可安全传参、数量与体积在 ARG_MAX 预算内。
pub(crate) fn plan_stage(top_entries: &[String]) -> Option<String> {
    if top_entries.is_empty()
        || top_entries.len() > MAX_STAGE_ENTRIES
        || top_entries.iter().map(String::len).sum::<usize>() > MAX_STAGE_ARG_BYTES
        || !top_entries.iter().all(|entry| is_stageable_entry(entry))
    {
        return None;
    }
    let id = new_stage_id();
    is_safe_stage_id(&id).then_some(id)
}

/// 列档汇总（流式校验：从不整档驻留内存，也不受 exec 输出上限截断——
/// 旧实现的 16 MiB 截断会让越界成员落在截断点之后而漏检）。
#[derive(Default)]
pub(crate) struct ListSummary {
    pub members: usize,
    pub unsafe_member: bool,
    pub top_entries: Vec<String>,
    seen: HashSet<String>,
}

impl ListSummary {
    pub(crate) fn add(&mut self, line: &str) {
        self.members += 1;
        if contains_unsafe_members(line) {
            self.unsafe_member = true;
        }
        for entry in unique_top_level_entries(line) {
            if self.seen.insert(entry.clone()) {
                self.top_entries.push(entry);
            }
        }
    }
}

/// 进度事件发射器（`sftp/extract/progress`）；headless（无 emitter）时空转。
struct Progress<'a> {
    emitter: Option<&'a PluginEmitter>,
    exec_id: &'a str,
    session_id: &'a str,
    archive: &'a str,
    total: Option<u64>,
    started: Instant,
}

impl Progress<'_> {
    fn emit(&self, phase: &str, done: Option<u64>, mode: &str) {
        let Some(emitter) = self.emitter else { return };
        let _ = emitter.event(
            "sftp/extract/progress",
            json!({
                "execId": self.exec_id,
                "sessionId": self.session_id,
                "archivePath": self.archive,
                "phase": phase,
                "doneBytes": done,
                "totalBytes": self.total,
                "progressKnown": done.is_some(),
                "elapsedMs": self.started.elapsed().as_millis() as u64,
                "mode": mode,
            }),
        );
    }
}

pub(crate) struct ExtractRequest<'a> {
    pub session_id: &'a str,
    pub archive_path: &'a str,
    pub destination_path: &'a str,
    pub overwrite: bool,
    pub sudo: bool,
    pub exec_id: Option<&'a str>,
    pub archive_size_hint: Option<u64>,
    pub stall_secs: Option<u64>,
}

/// `sftp/extract` — 解包远端 `.tar.gz`/`.tgz`/`.tar` 到 `destination_path`。
///
/// 先列档（流式校验越界成员、收集顶层条目），再解包。`overwrite=false`（仅
/// 非 sudo）时顶层撞名即在写入前中止。sudo：列档/解包都经 sudo 编排，撞名
/// 预检跳过（整包语义恒覆盖）。两阶段都带心跳与无进展判停；解包优先走暂存
/// 目录原子进位，失败/取消/判停不在目标里留半个文件夹。
pub(crate) async fn extract(
    runtime: &SshRuntime,
    request: ExtractRequest<'_>,
    emitter: Option<&PluginEmitter>,
) -> Result<Value, String> {
    let ExtractRequest {
        session_id,
        archive_path,
        destination_path,
        overwrite,
        sudo,
        exec_id,
        archive_size_hint,
        stall_secs,
    } = request;
    runtime.ensure_writable(session_id).await?;
    let archive = normalize_remote_path(archive_path)?;
    let destination = normalize_remote_path(destination_path)?;
    let compressed = tar_z_flag(&archive)?;
    let stall = Duration::from_secs(
        stall_secs
            .unwrap_or(DEFAULT_STALL_SECS)
            .clamp(MIN_STALL_SECS, MAX_STALL_SECS),
    );
    let exec_id = exec_id
        .filter(|id| !id.is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| Uuid::new_v4().to_string());
    let started = Instant::now();

    // 归档大小：进度分母与无 /proc 预算的依据。调用方给了提示（整包车道恒给，
    // 即刚传完的归档大小）就不再为它多花一个 SFTP 往返；否则 SFTP stat，sudo
    // 车道的归档可能对登录用户不可读，stat 失败则大小未知。
    let size = match archive_size_hint {
        Some(hint) => Some(hint),
        None => match runtime.sftp(session_id).await {
            Ok(sftp) => sftp
                .lock()
                .await
                .metadata(archive.clone())
                .await
                .ok()
                .and_then(|metadata| metadata.size),
            Err(_) => None,
        },
    };

    let progress = Progress {
        emitter,
        exec_id: &exec_id,
        session_id,
        archive: &archive,
        total: size,
        started,
    };
    // 阶段一：列档。
    progress.emit("listing", None, "");
    let mut summary = ListSummary::default();
    let list_command = build_list_command(&archive, compressed);
    let list_end = run_job(
        runtime,
        session_id,
        sudo,
        &exec_id,
        &list_command,
        Watchdog::new(stall, size, Instant::now()),
        |line, _| match line {
            JobLine::Member(name) => summary.add(name),
            JobLine::Beat(pos) => progress.emit("listing", *pos, ""),
            _ => {}
        },
    )
    .await;
    if let Some(error) = failure_message("archive listing", &list_end, &archive, false) {
        return Err(error);
    }
    if summary.unsafe_member {
        return Err(
            "Archive contains absolute or '..' members that would escape the destination"
                .to_string(),
        );
    }
    if summary.members == 0 || summary.top_entries.is_empty() {
        return Err("Archive is empty or could not be listed".to_string());
    }
    if !overwrite && !sudo {
        let sftp = runtime.sftp(session_id).await?;
        let session = sftp.lock().await;
        for entry in &summary.top_entries {
            let candidate = format!("{}/{}", destination.trim_end_matches('/'), entry);
            if session.symlink_metadata(candidate).await.is_ok() {
                return Err(format!(
                    "Destination already contains '{entry}'; pass overwrite to replace it"
                ));
            }
        }
    }

    // 阶段二：解包。
    let stage_id = plan_stage(&summary.top_entries);
    let command = build_extract_command(
        &archive,
        &destination,
        compressed,
        stage_id.as_deref(),
        &summary.top_entries,
    );
    let mut mode = String::from("direct");
    let mut last_phase = "extracting";
    let extract_end = run_job(
        runtime,
        session_id,
        sudo,
        &exec_id,
        &command,
        Watchdog::new(stall, size, Instant::now()),
        |line, watchdog| match line {
            JobLine::Mode(value) => mode = value.clone(),
            JobLine::Finalizing => {
                last_phase = "finalizing";
                // 无 /proc 的服务器没有字节位置：收尾事件也不谎报「已读满」。
                let done = if watchdog.progress_known() {
                    size
                } else {
                    None
                };
                progress.emit("finalizing", done, &mode);
            }
            JobLine::Beat(pos) => progress.emit(last_phase, *pos, &mode),
            _ => {}
        },
    )
    .await;
    if let Some(error) = failure_message("extract", &extract_end, &archive, mode != "stage") {
        return Err(error);
    }
    Ok(json!({
        "success": true,
        "mode": if mode == "stage" { "staged" } else { "direct" },
        "entries": summary.members,
        "elapsedMs": started.elapsed().as_millis() as u64,
    }))
}

/// `sftp/extract/probe` — 整包车道上传**之前**的能力探测：远端是否有可用的
/// tar（与真实作业同样的 `-f - -C --` 形态走一遍建档/列档/解包），以及目标
/// 文件系统剩余空间是否够「归档 + 解包产物」。不可用 → 前端无声回退逐文件
/// 车道。探测本身失败（exec 被禁等）按不支持处理。
pub(crate) async fn probe(
    runtime: &SshRuntime,
    session_id: &str,
    destination_path: &str,
    archive_size: Option<u64>,
    sudo: bool,
) -> Result<Value, String> {
    let destination = normalize_remote_path(destination_path)?;
    let command = build_probe_command(&destination);
    let outcome = runtime
        .exec(session_id, None, &command, sudo, Some(60))
        .await;
    let output = match outcome {
        Ok(outcome) => outcome
            .get("output")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_string(),
        Err(error) => {
            return Ok(json!({
                "supported": false,
                "reason": format!("probe failed: {error}"),
            }));
        }
    };
    let probe = TarProbe::from_output(&output);
    let free_bytes = probe.free_kib.map(|kib| kib.saturating_mul(1024));
    let needed = archive_size.map(required_free_bytes);
    let enough_space = match (free_bytes, needed) {
        (Some(free), Some(needed)) => Some(free >= needed),
        _ => None,
    };
    let reason = if !probe.present {
        Some("tar not found on the server")
    } else if !probe.round_trip {
        Some("the server's tar failed the create/list/extract self-test")
    } else if enough_space == Some(false) {
        Some("not enough free space for the archive plus its unpacked contents")
    } else {
        None
    };
    Ok(json!({
        "supported": probe.supported() && enough_space != Some(false),
        "tar": probe.present,
        "selfTest": probe.round_trip,
        "flavor": probe.flavor(),
        "version": probe.version,
        "gzip": probe.gzip,
        "progress": probe.progress,
        "freeBytes": free_bytes,
        "requiredBytes": needed,
        "enoughSpace": enough_space,
        "reason": reason,
    }))
}

/// 整包车道对目标文件系统的占用：归档本身 + 解包产物（≈ 同等大小）+ 余量。
pub(crate) fn required_free_bytes(archive_size: u64) -> u64 {
    archive_size
        .saturating_mul(2)
        .saturating_add(32 * 1024 * 1024)
}
