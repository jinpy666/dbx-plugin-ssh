//! Extended server metrics: per-interface network rates and top processes,
//! appended to the base CPU/memory/disk sample from [`crate::exec`].
//!
//! The collector stays a single POSIX shell command in the same style as the
//! base script: two network counter snapshots separated by `sleep 1`
//! (`/proc/net/dev` on Linux, `netstat -ibn` on macOS/BSD) and one `ps`
//! invocation sorted by CPU. CPU/memory/load/uptime prefer the Linux `/proc`
//! readers and fall back to sysctl/`vm_stat`/`iostat` on macOS; the fallback
//! branches re-emit the same line shapes so the shared parsers stay
//! unchanged. All parsing lives in pure functions so Linux and macOS sample
//! fixtures can be unit-tested without a server.

use std::collections::BTreeMap;

use russh::client::Handle;
use serde::Serialize;

// Lives in its own file but stays nested under `crate::metrics` so main.rs's
// flat `mod` list (integrator-owned) is untouched.
#[path = "metrics_gpu.rs"]
pub mod metrics_gpu;

use crate::exec::exec_plain;
use crate::ssh::SshClient;

/// Seconds between the two network counter snapshots (the `sleep 1` in the
/// collector script); used as the denominator for B/s rates.
const NET_SAMPLE_INTERVAL_SECS: f64 = 1.0;
/// Cap for the process command column so the payload stays small.
const PROCESS_COMMAND_MAX_CHARS: usize = 120;
const PROCESS_TOP_LIMIT: usize = 8;
/// 概览页「内存使用详细」卡的进程数上限（按 RSS 排序取前 10）。
pub const PROCESS_MEMORY_TOP_LIMIT: usize = 10;

const METRICS_SCRIPT: &str = concat!(
    "echo \"hostname=$(hostname 2>/dev/null)\"; ",
    "echo \"kernel=$(uname -r 2>/dev/null)\"; ",
    // Linux /proc first; macOS/BSD falls back to sysctl (braces stripped so
    // the parser sees three plain floats).
    "echo \"loadavg=$(cat /proc/loadavg 2>/dev/null || sysctl -n vm.loadavg 2>/dev/null | tr -d '{}')\"; ",
    // /proc/uptime is two floats; kern.boottime is `{ sec = N, usec = … }` —
    // capture the first `=` value (greedy `.*sec` would grab `usec`).
    "if [ -r /proc/uptime ]; then echo \"uptime=$(cat /proc/uptime 2>/dev/null)\"; ",
    "else boot=$(sysctl -n kern.boottime 2>/dev/null | sed -n 's/^[^=]*= *\\([0-9][0-9]*\\).*/\\1/p'); ",
    "[ -n \"$boot\" ] && echo \"uptime=$(( $(date +%s) - boot ))\"; fi; ",
    "echo \"nproc=$(nproc 2>/dev/null || getconf _NPROCESSORS_ONLN 2>/dev/null)\"; ",
    // Linux CPU and network counters share the same one-second sample window.
    "cpu_first=''; if [ -r /proc/stat ]; then cpu_first=$(grep -E '^cpu([0-9]| )' /proc/stat); fi; ",
    "echo '--net--'; ",
    "if [ -r /proc/net/dev ]; then cat /proc/net/dev 2>/dev/null; ",
    "elif command -v netstat >/dev/null 2>&1; then netstat -ibn 2>/dev/null; fi; ",
    "echo '--net-wait--'; sleep 1; ",
    "echo '--cpu--'; ",
    "if [ -r /proc/stat ]; then printf '%s\\n' \"$cpu_first\"; grep -E '^cpu([0-9]| )' /proc/stat; ",
    // macOS: `iostat -c 2` takes two samples 1s apart; the second is a real
    // delta. The us/sy/id columns sit at a variable offset (per-disk columns
    // precede them), so anchor on the header row and re-emit the percentages
    // as two synthetic tick rows for the shared delta parser.
    "else iostat -c 2 2>/dev/null | awk 'NR==2{for(i=1;i<=NF;i++) if($i==\"id\") c=i} END{if(c){us=$(c-2); sy=$(c-1); id=$c; if (us ~ /^[0-9]+$/ && sy ~ /^[0-9]+$/ && id ~ /^[0-9]+$/) printf \"cpu  0 0 0 0 0\\ncpu  %d 0 0 %d 0\\n\", us+sy, id}}'; fi; ",
    "echo '--cpu-end--'; echo '--net2--'; ",
    "if [ -r /proc/net/dev ]; then cat /proc/net/dev 2>/dev/null; ",
    "elif command -v netstat >/dev/null 2>&1; then netstat -ibn 2>/dev/null; fi; ",
    // 两种列式的进程快照各只跑 **一次**，四张榜都从同一份输出里排序取头：
    // 之前每张榜各起一个 ps（合计 6 个），连接后每 5s 一次的采集在远端要
    // fork 6 个 ps 并对 100+ KB（含超长 java 命令行）各排一遍序，正好与
    // 首屏文件列表抢 SSH 服务端 CPU。
    "echo '--ps--'; ",
    "pseo=$(ps -eo pid=,user=,pcpu=,pmem=,args= 2>/dev/null || true); ",
    "printf '%s\\n' \"$pseo\" | sort -k3,3nr | head -n 8; ",
    "echo '--psm--'; ",
    "printf '%s\\n' \"$pseo\" | sort -k4,4nr | head -n 10; ",
    // `ps -eo` 在某些发行版/受限环境里不可用时（输出被 2>/dev/null 吞掉），
    // 用 `ps aux` 兜底：BSD 风格列固定，Linux/macOS 都认，解析走 parse_aux_lines。
    "echo '--psc--'; ",
    "psaux_out=$(ps aux 2>/dev/null || true); ",
    "aux_cpu=$(printf '%s\\n' \"$psaux_out\" | sort -k3,3nr | head -n 9); ",
    "aux_mem=$(printf '%s\\n' \"$psaux_out\" | sort -k4,4nr | head -n 11); ",
    "printf '%s\\n' \"$aux_cpu\"; ",
    "echo '--psx--'; ",
    "printf '%s\\n' \"$aux_mem\"; ",
    // 进程归属元数据：CPU/内存两榜涉及到的 pid，各自 readlink exe 与 cwd。
    // 目的是让「java --add-opens …」这类命令行在 UI 上显示成可辨认的短名。
    // pid 直接从上面已算好的两张 aux 榜里取，不再为取 pid 重跑 ps。
    "echo '--psmeta--'; ",
    "pids=$(printf '%s\\n' \"$aux_mem\" | awk 'NR>1{print $2}'; ",
    "printf '%s\\n' \"$aux_cpu\" | awk 'NR>1{print $2}'); ",
    "for pid in $(printf '%s\\n' \"$pids\" | sort -u); do ",
    "exe=$(readlink /proc/$pid/exe 2>/dev/null); cwd=$(readlink /proc/$pid/cwd 2>/dev/null); ",
    "cmd=$(tr '\\0\\n' '  ' < /proc/$pid/cmdline 2>/dev/null); ",
    // 字段分隔用 ASCII 0x1F（unit separator）：路径/命令行里的 `|` 不再错位，
    // 命令行里的换行在采集端已替换为空格（cmdline 的 NUL 分隔同理）。
    "printf '%s\\037%s\\037%s\\037%s\\n' \"$pid\" \"$exe\" \"$cwd\" \"$cmd\"; ",
    "done | sort -u; ",
    // Inode usage: `df -iP` keeps the portable layout on Linux; on macOS
    // `-P` silently forces block mode (inode columns vanish), so Darwin must
    // use bare `df -i` to get real iused/ifree/%iused. Column differences
    // are handled by the parser, not the command.
    "echo '--dfi--'; ",
    "if [ \"$(uname -s 2>/dev/null)\" = Darwin ]; then df -i 2>/dev/null | tail -n +2 | head -n 24; ",
    "else df -iP 2>/dev/null | tail -n +2 | head -n 24; fi; ",
    "echo '--mem--'; ",
    // MemFree/Buffers/Cached are captured alongside MemAvailable so the
    // parser's classic fallback (exec.rs) has real inputs on pre-3.14
    // kernels and the MSYS /proc shim (Git-Bash sh on Windows) — neither
    // carries MemAvailable, and without MemFree the fallback computes 0,
    // which pins the local dock band's MEM at 100%.
    "if [ -r /proc/meminfo ]; then grep -E '^(MemTotal|MemAvailable|MemFree|Buffers|Cached|SwapTotal|SwapFree):' /proc/meminfo 2>/dev/null; ",
    // macOS: total from hw.memsize (bytes -> kB); available = free + inactive
    // + speculative pages (vm_stat values carry a trailing dot); swap from
    // vm.swapusage in MB — all re-emitted in meminfo `Key: value kB` shape
    // so the shared parser stays unchanged.
    "else echo \"MemTotal: $(($(sysctl -n hw.memsize 2>/dev/null)/1024)) kB\"; ",
    "pskb=$(($(sysctl -n vm.pagesize 2>/dev/null || sysctl -n hw.pagesize 2>/dev/null)/1024)); ",
    "vm_stat 2>/dev/null | awk -v pskb=\"$pskb\" '/Pages free:/{f=$NF} /Pages inactive:/{ia=$NF} /Pages speculative:/{sp=$NF} END{gsub(/\\./,\"\",f); gsub(/\\./,\"\",ia); gsub(/\\./,\"\",sp); if (f!=\"\") printf \"MemAvailable: %d kB\\n\", (f+ia+sp)*pskb}'; ",
    "sysctl -n vm.swapusage 2>/dev/null | awk -F'[ =M]+' '{if ($2 != \"\") printf \"SwapTotal: %d kB\\nSwapFree: %d kB\\n\", $2*1024, $6*1024}'; fi; ",
    "echo '--df--'; df -kP 2>/dev/null | tail -n +2 | head -n 24; ",
    // Distribution identification (IMPL_PLAN §1.5): both standard paths,
    // first present wins; neither existing (BSD, busybox minimal) leaves the
    // section empty and the payload fields omitted entirely.
    "echo '--os--'; cat /etc/os-release 2>/dev/null || cat /usr/lib/os-release 2>/dev/null"
);

/// Collects the extended metrics sample over a new exec channel. Read-only
/// commands only; the extra `sleep 1` is bounded by the timeout below. The
/// GPU/NPU accelerator overviews ride the same document (best-effort probe,
/// see [`merge_accelerator_sections`]).
pub async fn collect_metrics(handle: &Handle<SshClient>) -> Result<serde_json::Value, String> {
    // Plugin-internal collector: no client setEnv so locale overrides on the
    // connection cannot reshape the output this parser expects. Optional
    // accelerator probes must not add their latency to the base sample.
    let (outcome, gpu, npu) = tokio::join!(
        exec_plain(
            handle,
            METRICS_SCRIPT,
            std::time::Duration::from_secs(30),
            &[],
        ),
        metrics_gpu::collect_gpu_overview(handle),
        metrics_gpu::collect_npu_overview(handle)
    );
    let outcome = outcome?;
    if outcome.exit_code != 0 && outcome.output.is_empty() {
        // output 被条件保证为空，格式化它只会产出 "failed: " 空因；退出码
        // 是这里唯一可用的线索。
        return Err(format!(
            "metrics collection failed (exit {})",
            outcome.exit_code
        ));
    }
    let mut metrics = parse_metrics_output(&outcome.output);
    merge_accelerator_sections(&mut metrics, gpu, npu);
    Ok(metrics)
}

/// `local/metrics`: the same collector run through the sidecar host's own
/// shell. Local terminals have no SSH session, so the dock panel's system
/// band samples the local machine instead of a remote one. POSIX sh only:
/// macOS/Linux have one; on Windows it comes from Git-Bash (MSYS), whose
/// /proc shim lacks MemAvailable — the parser's classic fallback (exec.rs)
/// covers that shape. GPU/NPU probes stay SSH-only — the base document omits
/// both sections and [`project_metrics_sections`] treats missing keys like
/// any other absent section.
pub fn collect_local_metrics() -> Result<serde_json::Value, String> {
    collect_local_metrics_with_shell("sh")
}

fn collect_local_metrics_with_shell(shell: &str) -> Result<serde_json::Value, String> {
    let output = std::process::Command::new(shell)
        .arg("-c")
        .arg(METRICS_SCRIPT)
        .output()
        .map_err(|error| format!("local metrics unavailable: {error}"))?;
    let text = String::from_utf8_lossy(&output.stdout).into_owned();
    // Same acceptance rule as [`collect_metrics`]: a non-zero exit with no
    // output is a failure; defensive `|| true` fallbacks normally keep the
    // script at 0 with parseable output even on partial /proc holes.
    if !output.status.success() && text.trim().is_empty() {
        return Err(format!(
            "local metrics collection failed: {}",
            output.status
        ));
    }
    Ok(parse_metrics_output(&text))
}

/// Merges the concurrently collected accelerator results under the `gpu` /
/// `npu` top-level keys. Best-effort by design: a failed probe (no
/// accelerator, restricted driver, exec hiccup) degrades to
/// `{"available": false}` so it can never fail the base metrics collection,
/// and [`project_metrics_sections`] treats the keys like any other section.
fn merge_accelerator_sections(
    metrics: &mut serde_json::Value,
    gpu: Result<serde_json::Value, String>,
    npu: Result<serde_json::Value, String>,
) {
    if let Some(object) = metrics.as_object_mut() {
        object.insert(
            "gpu".to_string(),
            gpu.unwrap_or_else(|_| serde_json::json!({ "available": false, "gpus": [] })),
        );
        object.insert(
            "npu".to_string(),
            npu.unwrap_or_else(
                |_| serde_json::json!({ "available": false, "cann": null, "devices": [] }),
            ),
        );
    }
}

/// Parses the collector output into the metrics JSON object: the base
/// CPU/memory/disk document plus the `network`, `processes`, `topMemory` and
/// per-disk `inodeUsePercent` extensions. Pure so it can be unit-tested
/// without a server.
pub fn parse_metrics_output(output: &str) -> serde_json::Value {
    let mut root = crate::exec::parse_metrics_output(output);
    if let Some(object) = root.as_object_mut() {
        let network = serde_json::to_value(parse_network_samples(output)).unwrap_or_default();
        object.insert("network".to_string(), network);
        let ps_section = section_of(output, "--ps--");
        let psmeta = parse_process_meta(section_of(output, "--psmeta--"));
        let psm_section = section_of(output, "--psm--");
        let psc_section = section_of(output, "--psc--");
        let psx_section = section_of(output, "--psx--");

        // CPU 榜：`ps -eo` 优先，`ps aux` 兜底。
        let mut process_rows = parse_process_lines(ps_section);
        if process_rows.is_empty() {
            process_rows = parse_aux_lines(psc_section, PROCESS_TOP_LIMIT);
        }
        apply_process_meta(&mut process_rows, &psmeta);
        let processes = serde_json::to_value(&process_rows).unwrap_or_default();
        object.insert("processes".to_string(), processes);

        // 内存榜：`--psm--` → `--psx--`(aux) → 用 CPU 榜按内存重排。
        let mut top_memory_rows = parse_process_lines_capped(psm_section, PROCESS_MEMORY_TOP_LIMIT);
        if top_memory_rows.is_empty() {
            top_memory_rows = parse_aux_lines(psx_section, PROCESS_MEMORY_TOP_LIMIT);
        }
        if top_memory_rows.is_empty() {
            top_memory_rows = process_rows.clone();
            top_memory_rows.sort_by(|a, b| {
                b.mem_percent
                    .partial_cmp(&a.mem_percent)
                    .unwrap_or(std::cmp::Ordering::Equal)
            });
        }
        apply_process_meta(&mut top_memory_rows, &psmeta);
        let top_memory = serde_json::to_value(top_memory_rows).unwrap_or_default();
        object.insert("topMemory".to_string(), top_memory);

        let core_percents = parse_core_cpu_percents(output);
        if !core_percents.is_empty() {
            if let Some(cpu) = object.get_mut("cpu") {
                cpu["corePercents"] = serde_json::json!(core_percents);
            }
        }
        // Distribution identification (IMPL_PLAN §1.5): `osId` / `osPretty`
        // are omitted entirely when the host has no readable os-release —
        // old callers and the frontend treat absence as "no badge".
        let (os_id, os_pretty) = parse_os_release(section_of(output, "--os--"));
        if let Some(id) = os_id {
            object.insert("osId".to_string(), serde_json::json!(id));
        }
        if let Some(pretty) = os_pretty {
            object.insert("osPretty".to_string(), serde_json::json!(pretty));
        }
    }
    merge_inode_usage(&mut root, section_of(output, "--dfi--"));
    root
}

fn parse_core_cpu_percents(output: &str) -> Vec<f64> {
    let mut samples: BTreeMap<u32, (Vec<i64>, Vec<i64>)> = BTreeMap::new();
    for line in section_of(output, "--cpu--").lines() {
        let mut fields = line.split_whitespace();
        let Some(name) = fields.next() else { continue };
        let Some(core) = name
            .strip_prefix("cpu")
            .and_then(|value| value.parse::<u32>().ok())
        else {
            continue;
        };
        let values = fields
            .filter_map(|field| field.parse::<i64>().ok())
            .collect::<Vec<_>>();
        if values.len() < 5 {
            continue;
        }
        let entry = samples.entry(core).or_default();
        if entry.0.is_empty() {
            entry.0 = values;
        } else {
            entry.1 = values;
        }
    }
    samples
        .into_iter()
        .filter_map(|(_, (first, second))| {
            if first.len() != second.len() || first.is_empty() {
                return None;
            }
            let delta = second
                .iter()
                .zip(&first)
                .map(|(next, previous)| next - previous)
                .collect::<Vec<_>>();
            let total: i64 = delta.iter().sum();
            if total <= 0 {
                return None;
            }
            let idle = delta[3] + delta[4];
            Some(((total - idle) as f64 * 1000.0 / total as f64).round() / 10.0)
        })
        .collect()
}

/// Strips one optional layer of single or double quotes from an os-release
/// value (shell-style quoting, per the os-release spec).
fn unquote_os_release_value(value: &str) -> &str {
    let value = value.trim();
    if value.len() >= 2
        && ((value.starts_with('"') && value.ends_with('"'))
            || (value.starts_with('\'') && value.ends_with('\'')))
    {
        &value[1..value.len() - 1]
    } else {
        value
    }
}

/// Parses `ID=` and `PRETTY_NAME=` from an os-release style text into
/// `(osId, osPretty)`. `ID_LIKE` never matches the `ID=` prefix; CRLF and
/// quoted values are tolerated; blank or missing values yield `None` so the
/// metrics payload omits the fields instead of writing empty strings.
pub fn parse_os_release(text: &str) -> (Option<String>, Option<String>) {
    let mut os_id: Option<String> = None;
    let mut os_pretty: Option<String> = None;
    for line in text.lines() {
        let line = line.trim();
        if let Some(value) = line.strip_prefix("ID=") {
            if os_id.is_none() {
                let parsed = unquote_os_release_value(value);
                if !parsed.is_empty() {
                    os_id = Some(parsed.to_string());
                }
            }
        } else if let Some(value) = line.strip_prefix("PRETTY_NAME=") {
            if os_pretty.is_none() {
                let parsed = unquote_os_release_value(value);
                if !parsed.is_empty() {
                    os_pretty = Some(parsed.to_string());
                }
            }
        }
    }
    (os_id, os_pretty)
}

/// Merges per-mount inode usage into the base `disks` array as an additive
/// `inodeUsePercent` field; mounts without inode data stay untouched.
fn merge_inode_usage(root: &mut serde_json::Value, inode_text: &str) {
    let usage = parse_inode_usage(inode_text);
    if usage.is_empty() {
        return;
    }
    let Some(disks) = root
        .get_mut("disks")
        .and_then(serde_json::Value::as_array_mut)
    else {
        return;
    };
    for disk in disks.iter_mut() {
        let Some(mount) = disk.get("mount").and_then(serde_json::Value::as_str) else {
            continue;
        };
        let Some((_, percent)) = usage.iter().find(|(entry_mount, _)| entry_mount == mount) else {
            continue;
        };
        if let Some(object) = disk.as_object_mut() {
            object.insert("inodeUsePercent".to_string(), serde_json::json!(percent));
        }
    }
}

/// Per-interface traffic counters and B/s rates between the two snapshots.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NetworkInterfaceMetrics {
    pub name: String,
    /// Receive rate in bytes per second between the two samples.
    pub rx_rate: f64,
    /// Transmit rate in bytes per second between the two samples.
    pub tx_rate: f64,
    /// Cumulative received bytes at the second sample.
    pub rx_total: u64,
    /// Cumulative transmitted bytes at the second sample.
    pub tx_total: u64,
}

/// A row of the top-process table (sorted by CPU, [`PROCESS_TOP_LIMIT`] max).
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProcessMetrics {
    pub pid: u64,
    pub user: String,
    pub cpu_percent: f64,
    pub mem_percent: f64,
    pub command: String,
    /// 真实可执行文件（`/proc/<pid>/exe`）；读不到（他人进程/非 Linux）时缺省。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub exe: Option<String>,
    /// 工作目录（`/proc/<pid>/cwd`）；Java 应用常靠它辨认归属。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cwd: Option<String>,
    /// 便于辨认的短名：Java 取 `-jar` 文件名，否则取 exe 文件名，最后回退命令行首词。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub display_name: Option<String>,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
struct NetCounters {
    rx: u64,
    tx: u64,
}

/// Extracts the raw text of a `--marker--` section: everything after the
/// marker line until the next `--…--` marker or end of output.
fn section_of<'a>(output: &'a str, marker: &str) -> &'a str {
    let mut start: Option<usize> = None;
    let mut cursor = 0;
    for line in output.split_inclusive('\n') {
        let trimmed = line.trim();
        if trimmed.len() > 4 && trimmed.starts_with("--") && trimmed.ends_with("--") {
            if let Some(begin) = start {
                return &output[begin..cursor];
            }
            if trimmed == marker {
                start = Some(cursor + line.len());
            }
        }
        cursor += line.len();
    }
    match start {
        Some(begin) => &output[begin..],
        None => "",
    }
}

/// Parses one counter snapshot (either `/proc/net/dev` or `netstat -ibn`
/// text) into per-interface cumulative byte counters. The two formats are
/// distinguished per line, and `netstat` rows repeat per address so the
/// maximum per interface name wins (mirrors tiny-rdm's awk dedup).
fn parse_net_counters(text: &str) -> BTreeMap<String, NetCounters> {
    let mut counters: BTreeMap<String, NetCounters> = BTreeMap::new();
    for line in text.lines() {
        if let Some((name, counter)) = parse_net_line(line) {
            let entry = counters.entry(name).or_default();
            if counter.rx > entry.rx {
                entry.rx = counter.rx;
            }
            if counter.tx > entry.tx {
                entry.tx = counter.tx;
            }
        }
    }
    counters
}

/// Parses one line of either network-counter format into `(name, counters)`.
fn parse_net_line(line: &str) -> Option<(String, NetCounters)> {
    let trimmed = line.trim();
    if trimmed.is_empty() {
        return None;
    }
    // Linux /proc/net/dev: `  eth0: rx_bytes packets … tx_bytes packets …`
    // (16 numeric columns, rx bytes at 0 and tx bytes at 8).
    if let Some((name, rest)) = trimmed.split_once(':') {
        let name = name.trim();
        if !name.is_empty() && !name.chars().any(char::is_whitespace) {
            let fields: Vec<&str> = rest.split_whitespace().collect();
            if fields.len() >= 16 {
                if let (Ok(rx), Ok(tx)) = (fields[0].parse::<u64>(), fields[8].parse::<u64>()) {
                    return Some((name.to_string(), NetCounters { rx, tx }));
                }
            }
        }
    }
    // macOS/BSD netstat -ibn:
    // `Name Mtu Network Address Ipkts Ierrs Ibytes Opkts Oerrs Obytes Coll`.
    // Rows without an Address collapse to 10 fields, but `Coll` is always
    // last, `Obytes` second to last, and `Ibytes` three columns before it.
    let fields: Vec<&str> = trimmed.split_whitespace().collect();
    if fields.len() < 10 || fields[0] == "Name" {
        return None;
    }
    let tx = fields[fields.len() - 2].parse::<u64>().ok()?;
    let rx = fields[fields.len() - 5].parse::<u64>().ok()?;
    Some((fields[0].to_string(), NetCounters { rx, tx }))
}

/// Builds the per-interface rate view from the two snapshots: rates in B/s
/// over [`NET_SAMPLE_INTERVAL_SECS`], cumulative totals from the second
/// sample. Interfaces without any traffic stay hidden; results are sorted by
/// total rate (busiest first, name as tiebreaker).
pub fn parse_network_samples(output: &str) -> Vec<NetworkInterfaceMetrics> {
    let first = parse_net_counters(section_of(output, "--net--"));
    let second = parse_net_counters(section_of(output, "--net2--"));
    let mut interfaces: Vec<NetworkInterfaceMetrics> = second
        .into_iter()
        .map(|(name, current)| {
            let previous = first.get(&name).copied().unwrap_or(current);
            let rx_rate = current.rx.saturating_sub(previous.rx) as f64 / NET_SAMPLE_INTERVAL_SECS;
            let tx_rate = current.tx.saturating_sub(previous.tx) as f64 / NET_SAMPLE_INTERVAL_SECS;
            NetworkInterfaceMetrics {
                name,
                rx_rate,
                tx_rate,
                rx_total: current.rx,
                tx_total: current.tx,
            }
        })
        .filter(|net| {
            net.rx_total > 0 || net.tx_total > 0 || net.rx_rate > 0.0 || net.tx_rate > 0.0
        })
        .collect();
    interfaces.sort_by(|a, b| {
        let a_rate = a.rx_rate + a.tx_rate;
        let b_rate = b.rx_rate + b.tx_rate;
        b_rate
            .partial_cmp(&a_rate)
            .unwrap_or(std::cmp::Ordering::Equal)
            .then_with(|| a.name.cmp(&b.name))
    });
    interfaces
}

/// Parses the `ps` top-process section of the collector output.
#[allow(dead_code)] // 供测试/后续复用保留；主流程按段解析以支持 aux 兜底
pub fn parse_processes(output: &str) -> Vec<ProcessMetrics> {
    parse_process_lines(section_of(output, "--ps--"))
}

/// Parses `ps -eo pid=,user=,pcpu=,pmem=,args=` lines (already sorted and
/// limited by the collector pipeline).
pub fn parse_process_lines(text: &str) -> Vec<ProcessMetrics> {
    parse_process_lines_capped(text, PROCESS_TOP_LIMIT)
}

/// 同 [`parse_process_lines`]，但行数上限由调用方给（内存榜取前 10）。
pub fn parse_process_lines_capped(text: &str, limit: usize) -> Vec<ProcessMetrics> {
    let mut processes = Vec::new();
    for line in text.lines() {
        let fields: Vec<&str> = line.split_whitespace().collect();
        // pid user cpu% mem% + at least one command token.
        if fields.len() < 5 {
            continue;
        }
        let Ok(pid) = fields[0].parse::<u64>() else {
            continue;
        };
        let Some(cpu_percent) = parse_percent(fields[2]) else {
            continue;
        };
        let Some(mem_percent) = parse_percent(fields[3]) else {
            continue;
        };
        let command = truncate_chars(&fields[4..].join(" "), PROCESS_COMMAND_MAX_CHARS);
        processes.push(ProcessMetrics {
            pid,
            user: fields[1].to_string(),
            cpu_percent,
            mem_percent,
            command,
            exe: None,
            cwd: None,
            display_name: None,
        });
        if processes.len() >= limit {
            break;
        }
    }
    processes
}

/// 一个 pid 的归属信息：`exe` 文件名、工作目录、`/proc/<pid>/cmdline` 全文
/// （`ps` 的 args 列会被宽度截断，`-jar`/主类常常正好被截掉）。
struct ProcessMeta {
    exe: String,
    cwd: String,
    cmdline: String,
}

/// 解析 `--psmeta--` 段（`pid<US>exe<US>cwd<US>cmdline`，后三项可空）。
/// US = ASCII 0x1F（采集脚本用 `printf '%s\037...'` 输出），避免路径/命令行
/// 里的 `|` 把字段切开。
fn parse_process_meta(text: &str) -> std::collections::HashMap<u64, ProcessMeta> {
    let mut map = std::collections::HashMap::new();
    for line in text.lines() {
        let mut parts = line.splitn(4, '\x1f');
        let (Some(pid), Some(exe), Some(cwd)) = (parts.next(), parts.next(), parts.next()) else {
            continue;
        };
        let Ok(pid) = pid.trim().parse::<u64>() else {
            continue;
        };
        let exe = exe.trim().trim_end_matches(" (deleted)");
        let exe = exe.rsplit('/').next().unwrap_or(exe).trim().to_string();
        let cmdline = parts.next().unwrap_or("").trim().to_string();
        map.insert(
            pid,
            ProcessMeta {
                exe,
                cwd: cwd.trim().to_string(),
                cmdline,
            },
        );
    }
    map
}

/// 主类短名：`com.vendor.fa6.dtl.Main` → `dtl.Main`（泛用的入口类名本身
/// 不可区分）；`com.vendor.fa6.DtlServer` → `DtlServer`。
fn class_display_name(class: &str) -> String {
    const GENERIC: [&str; 8] = [
        "Main",
        "Application",
        "App",
        "Bootstrap",
        "Launcher",
        "Start",
        "Startup",
        "Server",
    ];
    let segments: Vec<&str> = class.split('.').filter(|part| !part.is_empty()).collect();
    let simple = segments.last().copied().unwrap_or(class);
    if GENERIC.contains(&simple) && segments.len() >= 2 {
        return format!("{}.{}", segments[segments.len() - 2], simple);
    }
    simple.to_string()
}

/// 可辨认短名，按可信度从高到低：
/// 1. `-jar app.jar` → `app`；
/// 2. `-cp … com.vendor.App`（或 `java com.vendor.App`）→ `App`；
/// 3. 可执行文件名（`mysqld`、`nginx`）；
/// 4. 泛用解释器（java/python）+ 工作目录名，如 `java (dtl)`——同机多 JVM 时
///    靠它区分；
/// 5. 命令行首词。
fn derive_display_name(cmdline: &str, exe: &str, cwd: &str) -> String {
    let tokens: Vec<&str> = cmdline.split_whitespace().collect();
    if let Some(position) = tokens.iter().position(|token| *token == "-jar") {
        if let Some(jar) = tokens.get(position + 1) {
            let base = jar.rsplit('/').next().unwrap_or(jar);
            let stem = base.trim_end_matches(".jar");
            if !stem.is_empty() {
                return stem.to_string();
            }
        }
    }
    // `-cp/-classpath/--class-path`：取后面第一个非选项 token 当主类。
    if let Some(position) = tokens
        .iter()
        .position(|token| matches!(*token, "-cp" | "-classpath" | "--class-path"))
    {
        if let Some(main) = tokens
            .iter()
            .skip(position + 2)
            .find(|token| !token.starts_with('-') && token.contains('.'))
        {
            return class_display_name(main);
        }
    }
    // `java com.vendor.App`（无 -jar/-cp）：第一个含点的非选项 token。
    if let Some(position) = tokens
        .iter()
        .position(|token| *token == "java" || token.ends_with("/java"))
    {
        if let Some(main) = tokens
            .iter()
            .skip(position + 1)
            .find(|token| !token.starts_with('-') && token.contains('.'))
        {
            return class_display_name(main);
        }
    }
    if !exe.is_empty() {
        let generic = matches!(exe, "java" | "python" | "python3" | "node");
        let directory = cwd.trim_end_matches('/').rsplit('/').next().unwrap_or("");
        if generic && !directory.is_empty() && directory != "/" {
            return format!("{exe} ({directory})");
        }
        return exe.to_string();
    }
    let first = tokens.first().copied().unwrap_or_default();
    let base = first.rsplit('/').next().unwrap_or(first);
    if base.is_empty() {
        cmdline.to_string()
    } else {
        base.to_string()
    }
}

/// 把 exe / cwd / displayName 补进榜单行（读不到 meta 的行保持缺省）。
fn apply_process_meta(
    rows: &mut [ProcessMetrics],
    meta: &std::collections::HashMap<u64, ProcessMeta>,
) {
    for row in rows.iter_mut() {
        let Some(entry) = meta.get(&row.pid) else {
            continue;
        };
        let source = if entry.cmdline.is_empty() {
            &row.command
        } else {
            &entry.cmdline
        };
        row.display_name = Some(derive_display_name(source, &entry.exe, &entry.cwd));
        if !entry.exe.is_empty() {
            row.exe = Some(entry.exe.clone());
        }
        if !entry.cwd.is_empty() {
            row.cwd = Some(entry.cwd.clone());
        }
    }
}

/// `ps aux` 回退解析（`USER PID %CPU %MEM VSZ RSS TTY STAT START TIME COMMAND`）：
/// 跳过表头行；`ps -eo ...` 不可用时的兜底路径。
pub fn parse_aux_lines(text: &str, limit: usize) -> Vec<ProcessMetrics> {
    let mut processes = Vec::new();
    for line in text.lines() {
        let fields: Vec<&str> = line.split_whitespace().collect();
        if fields.len() < 11 || fields[0] == "USER" {
            continue;
        }
        let Ok(pid) = fields[1].parse::<u64>() else {
            continue;
        };
        let Some(cpu_percent) = parse_percent(fields[2]) else {
            continue;
        };
        let Some(mem_percent) = parse_percent(fields[3]) else {
            continue;
        };
        processes.push(ProcessMetrics {
            pid,
            user: fields[0].to_string(),
            cpu_percent,
            mem_percent,
            command: truncate_chars(&fields[10..].join(" "), PROCESS_COMMAND_MAX_CHARS),
            exe: None,
            cwd: None,
            display_name: None,
        });
        if processes.len() >= limit {
            break;
        }
    }
    processes
}

fn parse_percent(value: &str) -> Option<f64> {
    value.trim_end_matches('%').parse::<f64>().ok()
}

// —— Process management (ssh/processes/list, ssh/processes/kill) ———

/// Row cap for the full process list so the payload stays bounded.
pub const PROCESS_LIST_LIMIT: usize = 500;
/// Max chars kept of one process command line.
const PROCESS_LIST_COMMAND_MAX_CHARS: usize = 200;
/// Max listening ports reported per process (payload stays bounded even for
/// multi-socket daemons); the frontend shows the truncated list as-is.
pub const PROCESS_PORTS_MAX: usize = 16;

/// Sorted by CPU (busiest first) and capped server-side; the frontend
/// re-sorts client-side without refetching.
///
/// After the `ps` rows the same single read-only command appends three
/// best-effort sections (iShell-style fd counts and listening ports):
/// - `--fds--`: open fd count per pid. Pure shell builtins over
///   `/proc/<pid>/fd` — no extra process is spawned. Unreadable fd
///   directories (other users' processes without root) are skipped, so the
///   column is best-effort by design.
/// - `--sock--`: every `/proc/<pid>/fd/*` symlink pointing at a socket, as
///   `<path>\tsocket:[<inode>]`. `find -lname/-printf` only enumerates the
///   procfs symlinks (a single spawn); all mapping (inode -> port -> pid)
///   happens in the Rust parsers below.
/// - `--netp--`: raw `/proc/net/tcp` + `/proc/net/tcp6` dumps, parsed for
///   listening (state `0A`) sockets.
///
/// No `sudo`/privileged downgrade is used: `/proc/net/tcp{,6}` is
/// world-readable and the fd sections simply stay empty where procfs is
/// unreadable (macOS/BSD), matching the "best effort, blank when unknown"
/// contract. `ss -tlnp` was deliberately not added as a fallback — it cannot
/// attribute ports to pids without the same root rights, so it would add an
/// execution surface without recovering data (see parse functions).
const PROCESS_LIST_SCRIPT: &str = concat!(
    "(ps -eo pid=,ppid=,user=,pcpu=,pmem=,etime=,state=,args= 2>/dev/null || true) ",
    "| sort -k3,3nr | head -n 500; ",
    // 兜底：某些发行版/受限环境下 `ps -eo ...` 输出不可用（实测 CentOS7 目标机
    // 只吐零散数字），此时用 `ps aux` 的固定列布局重建进程表（无 ppid/etime）。
    "echo '--psaux--'; ",
    "(ps aux 2>/dev/null || true) | head -n 501; ",
    "echo '--fds--'; ",
    "if [ -d /proc/1 ]; then for d in /proc/[0-9]*; do set -- \"$d\"/fd/*; ",
    "{ [ -L \"$1\" ] || [ -e \"$1\" ]; } || continue; c=0; ",
    "for f in \"$d\"/fd/*; do c=$((c+1)); done; echo \"${d##*/} $c\"; done; fi; ",
    "echo '--sock--'; ",
    "find /proc/[0-9]*/fd -lname 'socket:*' -printf '%p\\t%l\\n' 2>/dev/null || true; ",
    "echo '--netp--'; ",
    "cat /proc/net/tcp /proc/net/tcp6 2>/dev/null || true"
);

/// One row of the full process list (same `ps` dialect as the top-process
/// section, plus ppid/etime/state for the management panel). `fd_count` and
/// `listen_ports` are best-effort extras: `None`/empty means the data was not
/// readable (other user's process, or non-Linux host) and the frontend shows
/// a placeholder instead of a zero.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProcessListRow {
    pub pid: u64,
    pub ppid: u64,
    pub user: String,
    pub cpu_percent: f64,
    pub mem_percent: f64,
    pub etime: String,
    pub state: String,
    pub command: String,
    /// Open file descriptors (`/proc/<pid>/fd` entries); `None` when unknown.
    pub fd_count: Option<u64>,
    /// Listening TCP ports owned by this pid (sorted, deduped, capped at
    /// [`PROCESS_PORTS_MAX`]); empty when unknown.
    pub listen_ports: Vec<u16>,
}

/// Collects the full process list over a new exec channel. Read-only.
pub async fn collect_process_list(handle: &Handle<SshClient>) -> Result<serde_json::Value, String> {
    let outcome = exec_plain(
        handle,
        PROCESS_LIST_SCRIPT,
        std::time::Duration::from_secs(15),
        &[],
    )
    .await?;
    Ok(serde_json::json!({ "processes": parse_full_process_list(&outcome.output) }))
}

/// Splits the collector output into its sections: the `ps` rows first, then
/// `--fds--` (pid + fd count), `--sock--` (procfs fd symlink dump) and
/// `--netp--` (/proc/net/tcp{,6} dump). Anything before the first marker is
/// the `ps` part.
fn split_process_sections(text: &str) -> (String, String, String, String, String) {
    let mut ps = String::new();
    let mut fds = String::new();
    let mut sock = String::new();
    let mut netp = String::new();
    let mut aux = String::new();
    let mut target = &mut ps;
    for line in text.lines() {
        match line.trim_end() {
            "--psaux--" => {
                target = &mut aux;
                continue;
            }
            "--fds--" => {
                target = &mut fds;
                continue;
            }
            "--sock--" => {
                target = &mut sock;
                continue;
            }
            "--netp--" => {
                target = &mut netp;
                continue;
            }
            _ => {}
        }
        target.push_str(line);
        target.push('\n');
    }
    (ps, fds, sock, netp, aux)
}

/// Parses `--fds--` rows (`<pid> <count>`) into a pid -> fd-count map.
pub fn parse_fd_counts(text: &str) -> BTreeMap<u64, u64> {
    let mut map = BTreeMap::new();
    for line in text.lines() {
        let mut fields = line.split_whitespace();
        let (Some(pid), Some(count)) = (fields.next(), fields.next()) else {
            continue;
        };
        let (Ok(pid), Ok(count)) = (pid.parse::<u64>(), count.parse::<u64>()) else {
            continue;
        };
        map.insert(pid, count);
    }
    map
}

/// Parses `--netp--` (/proc/net/tcp + /proc/net/tcp6) rows into an
/// inode -> local-port map for listening sockets only (state `0A`). Header
/// rows fail the hex port parse and are skipped; both the IPv4 and IPv6
/// tables share the column layout.
pub fn parse_listening_inodes(text: &str) -> BTreeMap<u64, u16> {
    let mut map = BTreeMap::new();
    for line in text.lines() {
        let fields: Vec<&str> = line.split_whitespace().collect();
        // sl local_address rem_address st tx:rx tr:when retrnsmt uid timeout inode ...
        if fields.len() < 10 || fields[3] != "0A" {
            continue;
        }
        let Some(port) = fields[1]
            .rsplit(':')
            .next()
            .and_then(|port| u16::from_str_radix(port, 16).ok())
        else {
            continue;
        };
        let Ok(inode) = fields[9].parse::<u64>() else {
            continue;
        };
        map.insert(inode, port);
    }
    map
}

/// Parses the `--sock--` dump (`/proc/<pid>/fd/<n>\tsocket:[<inode>]` rows
/// emitted by find(1)) into pid -> owned socket inodes.
pub fn parse_fd_socket_inodes(text: &str) -> BTreeMap<u64, Vec<u64>> {
    let mut map: BTreeMap<u64, Vec<u64>> = BTreeMap::new();
    for line in text.lines() {
        let Some((path, target)) = line.split_once('\t') else {
            continue;
        };
        let Some(pid_part) = path.strip_prefix("/proc/") else {
            continue;
        };
        let Some((pid, _)) = pid_part.split_once('/') else {
            continue;
        };
        let Ok(pid) = pid.parse::<u64>() else {
            continue;
        };
        let Some(inode) = target
            .strip_prefix("socket:[")
            .and_then(|value| value.strip_suffix(']'))
            .and_then(|value| value.parse::<u64>().ok())
        else {
            continue;
        };
        map.entry(pid).or_default().push(inode);
    }
    map
}

/// Fills `fd_count` / `listen_ports` from the parsed /proc sections.
fn attach_process_extras(
    mut rows: Vec<ProcessListRow>,
    fds: &BTreeMap<u64, u64>,
    inodes_by_pid: &BTreeMap<u64, Vec<u64>>,
    inode_ports: &BTreeMap<u64, u16>,
) -> Vec<ProcessListRow> {
    for row in &mut rows {
        row.fd_count = fds.get(&row.pid).copied();
        if let Some(inodes) = inodes_by_pid.get(&row.pid) {
            let mut ports: Vec<u16> = inodes
                .iter()
                .filter_map(|inode| inode_ports.get(inode).copied())
                .collect();
            ports.sort_unstable();
            ports.dedup();
            ports.truncate(PROCESS_PORTS_MAX);
            row.listen_ports = ports;
        }
    }
    rows
}

/// Parses the whole collector output (ps rows + the /proc sections) into the
/// final row list. Pure so the Linux/macOS shapes stay unit-testable without
/// a server.
pub fn parse_full_process_list(text: &str) -> Vec<ProcessListRow> {
    let (ps, fds, sock, netp, aux) = split_process_sections(text);
    // `ps -eo ...` 不可用时（输出为空/不可解析）退回 `ps aux` 重建进程表。
    let mut rows = parse_process_list(&ps);
    if rows.is_empty() {
        rows = parse_process_list_aux(&aux);
    }
    attach_process_extras(
        rows,
        &parse_fd_counts(&fds),
        &parse_fd_socket_inodes(&sock),
        &parse_listening_inodes(&netp),
    )
}

/// `ps aux` 兜底解析（进程管理页）：`-eo` 输出不可用时用它重建列表。
/// `ppid` 取不到填 0、`etime` 未知留空、`state` 直接透传 STAT 串（如 `Ss`）。
pub fn parse_process_list_aux(text: &str) -> Vec<ProcessListRow> {
    let mut rows = Vec::new();
    for line in text.lines() {
        let fields: Vec<&str> = line.split_whitespace().collect();
        // USER PID %CPU %MEM VSZ RSS TTY STAT START TIME COMMAND
        if fields.len() < 11 || fields[0] == "USER" {
            continue;
        }
        let Ok(pid) = fields[1].parse::<u64>() else {
            continue;
        };
        let cpu_percent = fields[2].parse::<f64>().unwrap_or(0.0);
        let mem_percent = fields[3].parse::<f64>().unwrap_or(0.0);
        rows.push(ProcessListRow {
            pid,
            ppid: 0,
            user: fields[0].to_string(),
            cpu_percent,
            mem_percent,
            etime: String::new(),
            state: fields[7].to_string(),
            command: truncate_chars(&fields[10..].join(" "), PROCESS_LIST_COMMAND_MAX_CHARS),
            fd_count: None,
            listen_ports: Vec::new(),
        });
        if rows.len() >= PROCESS_LIST_LIMIT {
            break;
        }
    }
    rows
}

/// Parses the process-list `ps` output. Pure so it can be unit-tested
/// without a server.
pub fn parse_process_list(text: &str) -> Vec<ProcessListRow> {
    let mut rows = Vec::new();
    for line in text.lines() {
        let fields: Vec<&str> = line.split_whitespace().collect();
        // pid ppid user cpu% mem% etime state + at least one command token.
        if fields.len() < 8 {
            continue;
        }
        let Ok(pid) = fields[0].parse::<u64>() else {
            continue;
        };
        let Ok(ppid) = fields[1].parse::<u64>() else {
            continue;
        };
        let Some(cpu_percent) = parse_percent(fields[3]) else {
            continue;
        };
        let Some(mem_percent) = parse_percent(fields[4]) else {
            continue;
        };
        rows.push(ProcessListRow {
            pid,
            ppid,
            user: fields[2].to_string(),
            cpu_percent,
            mem_percent,
            etime: fields[5].to_string(),
            state: fields[6].to_string(),
            command: truncate_chars(&fields[7..].join(" "), PROCESS_LIST_COMMAND_MAX_CHARS),
            // Best-effort extras are attached later by parse_full_process_list.
            fd_count: None,
            listen_ports: Vec::new(),
        });
        if rows.len() >= PROCESS_LIST_LIMIT {
            break;
        }
    }
    rows
}

/// Validates a kill request and renders the remote command. Pid 0/1 are
/// refused outright (init / the process group escape hatch); only a small
/// safe signal set is accepted.
pub fn kill_command(pid: u64, signal: u32) -> Result<String, String> {
    if pid <= 1 {
        return Err(format!(
            "Refusing to signal pid {pid}: init and pid 0 are protected"
        ));
    }
    let name = match signal {
        1 => "HUP",
        2 => "INT",
        9 => "KILL",
        15 => "TERM",
        _ => return Err(format!("Unsupported signal {signal}; use 1, 2, 9 or 15")),
    };
    Ok(format!("kill -{name} {pid}"))
}

/// Sends one signal to a remote process. Executed through the same
/// plugin-internal exec path as the metrics collector.
pub async fn kill_process(handle: &Handle<SshClient>, pid: u64, signal: u32) -> Result<(), String> {
    let command = kill_command(pid, signal)?;
    let outcome = exec_plain(handle, &command, std::time::Duration::from_secs(10), &[]).await?;
    if outcome.exit_code != 0 {
        return Err(format!(
            "kill failed (exit {}): {}",
            outcome.exit_code, outcome.output
        ));
    }
    Ok(())
}

/// Parses the `df -iP` inode section into `(mount, usePercent)` rows.
/// Dialects differ in where the percent column sits (GNU prints `IUse%`
/// fourth, busybox third), so the last `%`-suffixed token before the mount
/// column wins; header rows have none and are skipped.
pub fn parse_inode_usage(text: &str) -> Vec<(String, f64)> {
    let mut rows = Vec::new();
    for line in text.lines() {
        let fields: Vec<&str> = line.split_whitespace().collect();
        // filesystem <counts...> use% mount — at least 5 columns.
        if fields.len() < 5 {
            continue;
        }
        let Some(percent) = fields
            .iter()
            .rev()
            .skip(1)
            .find_map(|field| parse_percent(field))
        else {
            continue;
        };
        rows.push((fields[fields.len() - 1].to_string(), percent));
    }
    rows
}

fn truncate_chars(value: &str, max: usize) -> String {
    if value.chars().count() <= max {
        value.to_string()
    } else {
        value.chars().take(max).collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[cfg(unix)]
    #[test]
    fn local_collector_samples_the_sidecar_host() {
        // 真跑本机 sh（macOS/Linux 开发机即可，CI Windows 不编译该用例）：
        // 断言基础三段齐全即可，数值随机器漂移不作断言。
        let sample = collect_local_metrics().expect("local collector should run on unix hosts");
        assert!(sample.get("cpu").is_some(), "cpu section missing: {sample}");
        assert!(
            sample.get("memory").is_some(),
            "memory section missing: {sample}"
        );
        assert!(
            sample.get("network").is_some(),
            "network section missing: {sample}"
        );
        assert!(
            sample.get("gpu").is_none(),
            "gpu probe must stay ssh-only: {sample}"
        );
    }

    #[test]
    fn collector_grep_captures_memfree_for_the_available_fallback() {
        // 解析端（exec.rs）缺 MemAvailable 时回退 free+buffers+cached；采集端
        // 的 grep 必须把这三个键带出来，否则回退算出 0——MSYS（Windows 本地
        // 终端经 Git-Bash sh）与 pre-3.14 内核都没有 MemAvailable，MEM 带会
        // 恒定钉在 100%。整段断言精确钉住 grep 模式，不做字符串切片手术
        // （切片法在脚本新增第二个 grep -E 时会静默取错片段）。
        assert!(
            METRICS_SCRIPT.contains(
                "grep -E '^(MemTotal|MemAvailable|MemFree|Buffers|Cached|SwapTotal|SwapFree):'",
            ),
            "meminfo grep must capture every key the parser's MemAvailable fallback reads"
        );
    }

    #[test]
    fn msys_meminfo_shape_parses_with_nonzero_available() {
        // 真实 MSYS（Git-Bash sh）/proc/meminfo 经采集 grep 后的准确形状：
        // 只有 MemTotal/MemFree/SwapTotal/SwapFree，没有 MemAvailable。
        // availableBytes 必须落在 MemFree 上，used 不得退化为 total。
        let output = "\
hostname=win-pc
--mem--
MemTotal:       16772124 kB
MemFree:         9774672 kB
SwapTotal:       2490368 kB
SwapFree:        2452336 kB
";
        let sample = parse_metrics_output(output);
        assert_eq!(sample["memory"]["totalBytes"], 16_772_124_u64 * 1024);
        assert_eq!(sample["memory"]["availableBytes"], 9_774_672_u64 * 1024);
        assert_eq!(
            sample["memory"]["usedBytes"],
            (16_772_124_u64 - 9_774_672) * 1024
        );
    }

    #[cfg(windows)]
    #[test]
    fn local_collector_end_to_end_on_windows() {
        // Windows 端到端：MEM 带的三个数值必须满足 available > 0 且 used <
        // total——这正是 MSYS 缺 MemAvailable 时曾退化为 MEM=100% 的现场。
        //
        // sh 探测按候选顺序：PATH 之外再试 Git-Bash 标准安装路径——runner 与
        // 常规开发机的 PATH 通常只有 Git\cmd（git.exe），sh.exe 所在的
        // usr\bin 不在 PATH，且不能把整个 usr\bin 挂上去（coreutils 的
        // link.exe 会抢占 MSVC 链接器，见 dbx-ssh-dev 技能的 Windows 故障
        // 表）。CI（windows-regression）里 sh 必须可达，缺失即失败——静默
        // 跳过会让这个双端修复的回归防线变成纸面；本地开发机允许跳过。
        const SH_CANDIDATES: [&str; 3] = [
            "sh",
            "C:\\Program Files\\Git\\bin\\sh.exe",
            "C:\\Program Files\\Git\\usr\\bin\\sh.exe",
        ];
        let sh = SH_CANDIDATES.into_iter().find(|sh| {
            std::process::Command::new(sh)
                .arg("-c")
                .arg("true")
                .output()
                .is_ok()
        });
        let Some(sh) = sh else {
            if std::env::var_os("CI").is_some() {
                panic!("CI must provide a POSIX sh (Git-Bash); fix the environment, not this assertion");
            }
            eprintln!("skipped: no sh on PATH or standard Git-Bash install");
            return;
        };
        let sample = collect_local_metrics_with_shell(sh)
            .expect("local collector should run with sh present");
        let memory = &sample["memory"];
        let total = memory["totalBytes"].as_u64().expect("totalBytes");
        let available = memory["availableBytes"].as_u64().expect("availableBytes");
        let used = memory["usedBytes"].as_u64().expect("usedBytes");
        assert!(total > 0, "totalBytes must be positive: {sample}");
        assert!(available > 0, "availableBytes degenerated to 0: {sample}");
        assert!(
            used < total,
            "usedBytes degenerated to total (MEM band pins at 100%): {sample}"
        );
    }

    /// Full collector output in Linux shape: /proc/net/dev twice around the
    /// process table, followed by the base sections.
    const LINUX_FIXTURE: &str = "\
hostname=web-01
kernel=6.1.0-18-amd64
loadavg=0.28 0.42 0.35 1/887 23456
uptime=987654.32 456789.01
nproc=8
--net--
Inter-|   Receive                                                |  Transmit
 face |bytes    packets errs drop fifo frame compressed multicast|bytes    packets errs drop fifo colls carrier compressed
    lo: 5000    50    0    0    0     0          0         0  5000    50    0    0    0     0       0          0
  eth0: 1000    10    0    0    0     0          0         0  2000    20    0    0    0     0       0          0
  eth1: 0    0    0    0    0     0          0         0  0    0    0    0    0     0       0          0
--net2--
Inter-|   Receive                                                |  Transmit
 face |bytes    packets errs drop fifo frame compressed multicast|bytes    packets errs drop fifo colls carrier compressed
    lo: 6500    65    0    0    0     0          0         0  6500    65    0    0    0     0       0          0
  eth0: 3000    30    0    0    0     0          0         0  2500    25    0    0    0     0       0          0
  eth1: 0    0    0    0    0     0          0         0  0    0    0    0    0     0       0          0
--ps--
  1234 root        12.5  4.2 /usr/sbin/nginx -c /etc/nginx/nginx.conf
   567 alice        8.0  1.1 /usr/bin/python3 /opt/app/server.py --port 8080
   999 postgres      2.3 12.8 postgres: writer process
--psm--
   999 postgres      2.3 12.8 postgres: writer process
  1234 root        12.5  4.2 /usr/sbin/nginx -c /etc/nginx/nginx.conf
   567 alice        8.0  1.1 /usr/bin/python3 /opt/app/server.py --port 8080
--dfi--
Filesystem Inodes IUsed IFree IUse% Mounted on
/dev/sda1 3200000 320000 2880000 10% /
/dev/sdb1 40960 18432 22528 55% /srv
--mem--
MemTotal:       16308856 kB
MemAvailable:   12000000 kB
SwapTotal:      2047996 kB
SwapFree:       2047996 kB
--cpu--
cpu  100 0 200 8000 40 0 0 0 0 0
cpu  200 0 300 8100 40 0 0 0 0 0
--df--
/dev/sda1 51469868 23456780 25879924 48% /
/dev/sdb1 1024000 512000 512000 50% /srv
/dev/sdc1 2048000 1024000 1024000 50% /var
";

    /// Collector output in post-fix macOS shape: sysctl/vm_stat/iostat
    /// fallbacks re-emit the Linux line shapes (`loadavg`/`uptime` keys,
    /// meminfo-style `--mem--` rows, synthetic `cpu` tick rows), `netstat
    /// -ibn` network counters and bare `df -i` inode columns.
    const MACOS_FIXTURE: &str = "\
hostname=mac-mini
kernel=25.0.0
loadavg= 164.17 195.50 176.54
uptime=1789900000
nproc=10
--net--
Name       Mtu   Network       Address            Ipkts  Ierrs     Ibytes    Opkts  Oerrs     Obytes  Coll
lo0        16384 <Link#1>                       12345      0     1000    12345      0     1000     0
en0        1500  <Link#4>    aa:bb:cc:dd:ee:ff    98765      0  1000000    54321      0   200000     0
en0        1500  fe80::%en0/64 fe80::1%en0        98765      0   900000    54321      0   150000     0
en0        1500  192.168.1    192.168.1.10       98765      0  1000000    54321      0   200000     0
--net2--
Name       Mtu   Network       Address            Ipkts  Ierrs     Ibytes    Opkts  Oerrs     Obytes  Coll
lo0        16384 <Link#1>                       12346      0     2000    12346      0     2000     0
en0        1500  <Link#4>    aa:bb:cc:dd:ee:ff    98805      0  1500000    54361      0   240000     0
en0        1500  fe80::%en0/64 fe80::1%en0        98805      0  1100000    54361      0   200000     0
en0        1500  192.168.1    192.168.1.10       98805      0  1500000    54361      0   240000     0
--ps--
   321 jin          45.1  8.3 /Applications/DBX.app/Contents/MacOS/DBX
   402 root         3.2  0.4 /usr/libexec/taskgated
--psm--
   321 jin          45.1  8.3 /Applications/DBX.app/Contents/MacOS/DBX
   402 root         3.2  0.4 /usr/libexec/taskgated
--dfi--
Filesystem         512-blocks       Used Available Capacity  iused      ifree %iused  Mounted on
/dev/disk3s1s1     1942700360   24682824  96661440    21%   458732  480207920    0%   /
devfs                     541        541         0  100%      936          0  100%   /dev
--mem--
MemTotal: 33554432 kB
MemAvailable: 6104352 kB
SwapTotal: 18874368 kB
SwapFree: 809216 kB
--cpu--
cpu  0 0 0 0 0
cpu  97 0 0 3 0
--df--
/dev/disk3s1s1 971350180 12341412 48020792 21% /
devfs 270 270 0 100% /dev
";

    #[test]
    fn parses_linux_network_rates_and_totals() {
        let network = parse_network_samples(LINUX_FIXTURE);
        // Busy interfaces first; the idle eth1 is hidden.
        assert_eq!(network.len(), 2);
        assert_eq!(network[0].name, "lo");
        assert_eq!(network[0].rx_rate, 1500.0);
        assert_eq!(network[0].tx_rate, 1500.0);
        assert_eq!(network[0].rx_total, 6500);
        // eth0: rx delta 2000, tx delta 500.
        let eth0 = network.iter().find(|net| net.name == "eth0").unwrap();
        assert_eq!(eth0.rx_rate, 2000.0);
        assert_eq!(eth0.tx_rate, 500.0);
        assert_eq!(eth0.rx_total, 3000);
        assert_eq!(eth0.tx_total, 2500);
    }

    #[test]
    fn parses_macos_netstat_headers_and_duplicate_rows() {
        let network = parse_network_samples(MACOS_FIXTURE);
        assert_eq!(network.len(), 2);
        // en0 aggregates the max across per-address rows: rx 1000000 -> 1500000.
        let en0 = network.iter().find(|net| net.name == "en0").unwrap();
        assert_eq!(en0.rx_rate, 500000.0);
        assert_eq!(en0.tx_rate, 40000.0);
        assert_eq!(en0.rx_total, 1500000);
        assert_eq!(en0.tx_total, 240000);
        let lo0 = network.iter().find(|net| net.name == "lo0").unwrap();
        assert_eq!(lo0.rx_rate, 1000.0);
        assert_eq!(lo0.tx_total, 2000);
        // Busiest interface sorts first.
        assert_eq!(network[0].name, "en0");
    }

    #[test]
    fn netstat_rows_without_address_collapse_to_ten_columns() {
        // Real `netstat -ibn` prints rows like lo0's <Link#1> line without an
        // Address column; Obytes stays second-to-last and Ibytes three before.
        let counters = parse_net_counters(
            "Name Mtu Network Address Ipkts Ierrs Ibytes Opkts Oerrs Obytes Coll\n\
             lo0 16384 <Link#1> 12345 0 1000 12345 0 2000 0\n\
             en0 1500 <Link#4> aa:bb:cc 10 0 100 20 0 300 0\n",
        );
        assert_eq!(
            counters.get("lo0"),
            Some(&NetCounters { rx: 1000, tx: 2000 })
        );
        assert_eq!(counters.get("en0"), Some(&NetCounters { rx: 100, tx: 300 }));
    }

    #[test]
    fn empty_or_missing_network_sections_yield_nothing() {
        assert!(parse_network_samples("--net--\n--net2--\n").is_empty());
        assert!(parse_network_samples("").is_empty());
        assert!(parse_network_samples("hostname=x\n--mem--\n").is_empty());
    }

    #[test]
    fn handles_counter_reset_between_samples() {
        let output = "\
--net--
eth0: 9000    9 0 0 0 0 0 0 8000 8 0 0 0 0 0 0
--net2--
eth0: 100    1 0 0 0 0 0 0 50 1 0 0 0 0 0 0
";
        let network = parse_network_samples(output);
        assert_eq!(network.len(), 1);
        // Counter reset clamps to zero instead of producing a huge spike.
        assert_eq!(network[0].rx_rate, 0.0);
        assert_eq!(network[0].tx_rate, 0.0);
        assert_eq!(network[0].rx_total, 100);
    }

    #[test]
    fn parses_top_processes_with_truncated_commands() {
        let processes = parse_processes(LINUX_FIXTURE);
        assert_eq!(processes.len(), 3);
        assert_eq!(processes[0].pid, 1234);
        assert_eq!(processes[0].user, "root");
        assert_eq!(processes[0].cpu_percent, 12.5);
        assert_eq!(processes[0].mem_percent, 4.2);
        assert_eq!(
            processes[0].command,
            "/usr/sbin/nginx -c /etc/nginx/nginx.conf"
        );
        assert_eq!(processes[2].pid, 999);
        assert_eq!(processes[2].user, "postgres");

        let long_command = "x".repeat(300);
        let text = format!("1 u 1.0 1.0 {long_command}\n");
        let parsed = parse_process_lines(&text);
        assert_eq!(parsed[0].command.chars().count(), PROCESS_COMMAND_MAX_CHARS);

        // Header-like or malformed lines are skipped.
        assert!(
            parse_process_lines("PID USER %CPU %MEM COMMAND\nnot-a-pid line here\n").is_empty()
        );
    }

    #[test]
    fn parses_aux_lines_and_skips_header_or_malformed_rows() {
        let text = "\
USER       PID %CPU %MEM    VSZ   RSS TTY      STAT START   TIME COMMAND
root         1  0.0  0.1  16800 11000 ?        Ss   12:00   0:01 /sbin/init splash
alice     2345 12.5  4.2 123456 78901 ?        Sl   12:01   1:23 java -jar /opt/app/service.jar --spring.profiles.active=prod
bad line
root         x  1.0  1.0 1 1 ? S 0:00 0:00 nope
";
        let rows = parse_aux_lines(text, PROCESS_TOP_LIMIT);
        assert_eq!(rows.len(), 2);
        assert_eq!(rows[0].pid, 1);
        assert_eq!(rows[0].user, "root");
        assert_eq!(rows[0].cpu_percent, 0.0);
        assert_eq!(rows[0].mem_percent, 0.1);
        assert_eq!(rows[0].command, "/sbin/init splash");
        assert_eq!(rows[1].pid, 2345);
        assert_eq!(rows[1].cpu_percent, 12.5);
        assert_eq!(rows[1].mem_percent, 4.2);
        assert!(rows[1].command.contains("java -jar /opt/app/service.jar"));
        assert!(parse_aux_lines(
            "USER PID %CPU %MEM VSZ RSS TTY STAT START TIME COMMAND\n",
            8
        )
        .is_empty());
        let many = (1..=5)
            .map(|pid| format!("u {pid} 1.0 1.0 1 1 ? S 0:00 0:00 cmd{pid}\n"))
            .collect::<String>();
        assert_eq!(parse_aux_lines(&many, 3).len(), 3);
    }

    #[test]
    fn parses_process_meta_with_unit_separator_and_tolerates_pipes() {
        let text =
            "1234\x1f/usr/lib/jvm/bin/java\x1f/srv/app\x1fjava -Dx=a|b -jar /srv/app/service.jar\n\
                    77\x1f/usr/sbin/nginx (deleted)\x1f/etc/nginx\x1fnginx: master process\n\
                    88\x1f\x1f\x1f\n\
                    junk\n\
                    x\x1f/usr/bin/a\x1f/b\x1fc\n";
        let meta = parse_process_meta(text);
        assert_eq!(meta.len(), 3);
        let java = &meta[&1234];
        assert_eq!(java.exe, "java");
        assert_eq!(java.cwd, "/srv/app");
        assert_eq!(java.cmdline, "java -Dx=a|b -jar /srv/app/service.jar");
        let nginx = &meta[&77];
        assert_eq!(nginx.exe, "nginx");
        assert_eq!(nginx.cmdline, "nginx: master process");
        let empty = &meta[&88];
        assert_eq!(empty.exe, "");
        assert_eq!(empty.cwd, "");
        assert_eq!(empty.cmdline, "");
    }

    #[test]
    fn class_display_name_keeps_specific_names_and_qualifies_generic_ones() {
        assert_eq!(class_display_name("com.vendor.fa6.dtl.Main"), "dtl.Main");
        assert_eq!(class_display_name("com.vendor.fa6.DtlServer"), "DtlServer");
        assert_eq!(class_display_name("com.vendor.App"), "vendor.App");
        assert_eq!(
            class_display_name("com.vendor.fa6.dtl.Application"),
            "dtl.Application"
        );
        assert_eq!(class_display_name("Solo"), "Solo");
        assert_eq!(class_display_name("a..b.Main"), "b.Main");
        assert_eq!(class_display_name(""), "");
    }

    #[test]
    fn derive_display_name_prefers_jar_then_main_class_then_exe() {
        assert_eq!(
            derive_display_name(
                "java -Xmx2g -jar /opt/app/service.jar --port=8080",
                "java",
                "/srv/app"
            ),
            "service"
        );
        assert_eq!(
            derive_display_name(
                "java -cp /opt/lib/*:/opt/app.jar com.vendor.fa6.dtl.Main",
                "java",
                "/srv/app"
            ),
            "dtl.Main"
        );
        assert_eq!(
            derive_display_name("java -Xms1g com.vendor.DtlServer", "java", "/srv/app"),
            "DtlServer"
        );
        assert_eq!(
            derive_display_name("mysqld --datadir=/var/lib/mysql", "mysqld", "/var/lib"),
            "mysqld"
        );
        assert_eq!(
            derive_display_name("python3 worker.py", "python3", "/srv/dtl"),
            "python3 (dtl)"
        );
        assert_eq!(
            derive_display_name("python3 worker.py", "python3", "/"),
            "python3"
        );
        assert_eq!(
            derive_display_name("/usr/local/bin/myapp --flag", "", ""),
            "myapp"
        );
        assert_eq!(derive_display_name("", "", ""), "");
        assert_eq!(derive_display_name("java -jar", "java", ""), "java");
        assert_eq!(
            derive_display_name("java -cp /tmp/lib com.vendor.App --spring", "java", "/"),
            "vendor.App"
        );
    }

    #[test]
    fn apply_process_meta_fills_optional_fields_and_keeps_unknown_rows() {
        let meta = parse_process_meta(
            "10\x1f/usr/bin/java\x1f/srv/app\x1fjava -jar /srv/app/orders.jar\n\
             20\x1f/usr/sbin/nginx\x1f\x1fnginx: master\n",
        );
        let mut rows = parse_process_lines(
            "10 alice 10.0 5.0 java -jar /srv/app/orders.jar --port 8080\n\
             30 bob 2.0 1.0 sshd: bob@pts/0\n\
             20 root 1.0 0.5 nginx: master process\n",
        );
        apply_process_meta(&mut rows, &meta);
        assert_eq!(rows[0].exe.as_deref(), Some("java"));
        assert_eq!(rows[0].cwd.as_deref(), Some("/srv/app"));
        assert_eq!(rows[0].display_name.as_deref(), Some("orders"));
        assert_eq!(rows[1].exe, None);
        assert_eq!(rows[1].cwd, None);
        assert_eq!(rows[1].display_name, None);
        assert_eq!(rows[2].exe.as_deref(), Some("nginx"));
        assert_eq!(rows[2].cwd, None);
        assert_eq!(rows[2].display_name.as_deref(), Some("nginx"));
    }

    #[test]
    fn metrics_output_applies_meta_and_prefers_aux_when_ps_eo_missing() {
        let output = "\
--ps--
--psm--
--psc--
USER PID %CPU %MEM VSZ RSS TTY STAT START TIME COMMAND
alice 4321 33.0 7.5 100000 50000 ? Sl 12:00 1:00 java -jar /opt/orders.jar
--psx--
USER PID %CPU %MEM VSZ RSS TTY STAT START TIME COMMAND
bob 8765 5.0 20.0 200000 90000 ? Sl 12:00 0:10 java -Xmx4g com.vendor.fa6.dtl.Main
--psmeta--
4321\x1f/usr/bin/java\x1f/srv/orders\x1fjava -jar /opt/orders.jar --port 8080
8765\x1f/usr/bin/java\x1f/srv/dtl\x1fjava -Xmx4g com.vendor.fa6.dtl.Main
";
        let metrics = parse_metrics_output(output);
        let processes = metrics["processes"].as_array().unwrap();
        assert_eq!(processes.len(), 1);
        assert_eq!(processes[0]["pid"], 4321);
        assert_eq!(processes[0]["exe"], "java");
        assert_eq!(processes[0]["cwd"], "/srv/orders");
        assert_eq!(processes[0]["displayName"], "orders");
        let top_memory = metrics["topMemory"].as_array().unwrap();
        assert_eq!(top_memory.len(), 1);
        assert_eq!(top_memory[0]["pid"], 8765);
        assert_eq!(top_memory[0]["exe"], "java");
        assert_eq!(top_memory[0]["displayName"], "dtl.Main");
    }

    #[test]
    fn parses_per_core_cpu_deltas_and_ignores_aggregate_only_samples() {
        let output = "\
--cpu--
cpu  100 0 100 800 0 0 0 0 0 0
cpu0 100 0 100 800 0 0 0 0 0 0
cpu1 100 0 100 0 800 0 0 0 0 0
cpu  150 0 150 850 0 0 0 0 0 0
cpu0 100 0 100 850 0 0 0 0 0 0
cpu1 200 0 200 0 900 0 0 0 0 0
";
        assert_eq!(parse_core_cpu_percents(output), vec![0.0, 66.7]);
        let metrics = parse_metrics_output(output);
        assert_eq!(metrics["cpu"]["corePercents"], json!([0.0, 66.7]));
        assert!(parse_core_cpu_percents(MACOS_FIXTURE).is_empty());
        assert!(metrics["cpu"]["corePercents"].is_array());
        assert!(parse_metrics_output(MACOS_FIXTURE)["cpu"]
            .get("corePercents")
            .is_none());
    }

    #[test]
    fn extended_json_keeps_base_fields_and_adds_defaults() {
        let metrics = parse_metrics_output(LINUX_FIXTURE);
        // Base fields from exec::parse_metrics_output stay intact.
        assert_eq!(metrics["hostname"], "web-01");
        assert_eq!(metrics["cpu"]["percent"], 66.7);
        assert_eq!(metrics["memory"]["totalBytes"], 16_308_856_u64 * 1024);
        // Network/process/dfi lines run before --mem--/--df-- so the base
        // parser must not misread them as disks: exactly the 3 real df rows.
        assert_eq!(metrics["disks"].as_array().unwrap().len(), 3);
        // New fields always exist (serde-default style for old callers).
        assert_eq!(metrics["network"][0]["name"], "lo");
        assert_eq!(metrics["network"][0]["rxRate"], 1500.0);
        assert_eq!(metrics["network"][0]["rxTotal"], 6500);
        assert_eq!(metrics["processes"][0]["pid"], 1234);
        assert_eq!(metrics["processes"][0]["cpuPercent"], 12.5);
        assert_eq!(metrics["processes"][0]["user"], "root");
        assert_eq!(metrics["topMemory"].as_array().unwrap().len(), 3);
    }

    #[test]
    fn parses_inode_usage_across_df_dialects() {
        // GNU layout: IUse% is the fourth column; busybox prints it third.
        // Header rows carry no percent token and are skipped.
        let rows = parse_inode_usage(
            "Filesystem Inodes IUsed IFree IUse% Mounted on\n\
             /dev/sda1 3200000 320000 2880000 10% /\n\
             tmpfs 100000 50000 50000 50% /run\n",
        );
        assert_eq!(
            rows,
            vec![("/".to_string(), 10.0), ("/run".to_string(), 50.0)]
        );

        let busybox = parse_inode_usage(
            "Filesystem Inodes Used Free Use% Mounted on\n\
             /dev/root 24576 4096 20480 17% /\n",
        );
        assert_eq!(busybox, vec![("/".to_string(), 17.0)]);

        assert!(parse_inode_usage("").is_empty());
        assert!(parse_inode_usage("Filesystem Inodes IUsed IFree IUse% Mounted on").is_empty());
    }

    #[test]
    fn inode_usage_merges_into_matching_mounts_only() {
        let metrics = parse_metrics_output(LINUX_FIXTURE);
        let disks = metrics["disks"].as_array().unwrap();
        assert_eq!(disks[0]["mount"], json!("/"));
        assert_eq!(disks[0]["inodeUsePercent"], 10.0);
        assert_eq!(disks[1]["mount"], json!("/srv"));
        assert_eq!(disks[1]["inodeUsePercent"], 55.0);
        // /var has no df -iP row: the field stays absent instead of nulling.
        assert_eq!(disks[2]["mount"], json!("/var"));
        assert!(disks[2].get("inodeUsePercent").is_none());
    }

    #[test]
    fn top_memory_processes_are_parsed_independently() {
        let metrics = parse_metrics_output(LINUX_FIXTURE);
        let top_memory = metrics["topMemory"].as_array().unwrap();
        assert_eq!(top_memory[0]["pid"], 999);
        assert_eq!(top_memory[0]["memPercent"], 12.8);
        assert_eq!(top_memory[0]["command"], "postgres: writer process");
        // The CPU-sorted `processes` list is untouched by the mem ordering.
        assert_eq!(metrics["processes"][0]["pid"], 1234);

        let empty = parse_metrics_output("--psm--\n--mem--\n");
        assert_eq!(empty["topMemory"].as_array().unwrap().len(), 0);
    }

    #[test]
    fn parses_macos_json_end_to_end() {
        let metrics = parse_metrics_output(MACOS_FIXTURE);
        assert_eq!(metrics["hostname"], "mac-mini");
        // sysctl 回退产出的负载与运行时长被解析成三个 load 与整数秒。
        assert_eq!(metrics["cpu"]["load1"], 164.17);
        assert_eq!(metrics["cpu"]["load15"], 176.54);
        assert_eq!(metrics["uptimeSeconds"], 1_789_900_000_u64);
        // iostat 百分比合成的 tick 行算出 CPU 繁忙率：(97+0)*100/(97+3)。
        assert_eq!(metrics["cpu"]["percent"], 97.0);
        // meminfo 形状的 sysctl 回退行给出完整内存与 swap 视图。
        assert_eq!(metrics["memory"]["totalBytes"], 34_359_738_368_u64);
        assert_eq!(metrics["memory"]["availableBytes"], 6_250_856_448_u64);
        assert_eq!(metrics["memory"]["usedBytes"], 28_108_881_920_u64);
        assert_eq!(metrics["memory"]["swapTotalBytes"], 19_327_352_832_u64);
        assert_eq!(metrics["memory"]["swapUsedBytes"], 18_498_715_648_u64);
        // df -i 的 %iused 列（最右百分号）胜过同行的 Capacity 21%。
        let disks = metrics["disks"].as_array().unwrap();
        assert_eq!(disks[0]["mount"], json!("/"));
        assert_eq!(disks[0]["inodeUsePercent"], 0.0);
        assert_eq!(disks[1]["mount"], json!("/dev"));
        assert_eq!(disks[1]["inodeUsePercent"], 100.0);
        // Network/process extensions stay intact on the fallback path.
        assert_eq!(metrics["network"].as_array().unwrap().len(), 2);
        assert_eq!(
            metrics["processes"][0]["command"],
            "/Applications/DBX.app/Contents/MacOS/DBX"
        );
        assert_eq!(metrics["processes"][0]["pid"], 321);
    }

    #[test]
    fn section_extraction_scopes_to_markers() {
        assert_eq!(
            section_of("--net--\nabc\n--net2--\ndef\n", "--net--"),
            "abc\n"
        );
        assert_eq!(
            section_of("--net--\nabc\n--net2--\ndef\n", "--net2--"),
            "def\n"
        );
        assert_eq!(section_of("no markers here", "--net--"), "");
        assert_eq!(section_of("--net--\nabc", "--net--"), "abc");
    }

    #[test]
    fn serializes_camel_case_payload() {
        let value = serde_json::to_value(NetworkInterfaceMetrics {
            name: "en0".into(),
            rx_rate: 1.5,
            tx_rate: 2.5,
            rx_total: 10,
            tx_total: 20,
        })
        .unwrap();
        assert_eq!(
            value,
            json!({"name": "en0", "rxRate": 1.5, "txRate": 2.5, "rxTotal": 10, "txTotal": 20})
        );
    }

    // —— A5: os-release identification ————————————————

    #[test]
    fn parses_os_release_id_and_pretty_name() {
        let text = "NAME=\"Ubuntu\"\nID=ubuntu\nID_LIKE=debian\n\
                    PRETTY_NAME=\"Ubuntu 22.04.3 LTS\"\nVERSION_ID=\"22.04\"\n";
        let (id, pretty) = parse_os_release(text);
        assert_eq!(id.as_deref(), Some("ubuntu"));
        assert_eq!(pretty.as_deref(), Some("Ubuntu 22.04.3 LTS"));
        // ID_LIKE must not be mistaken for ID.

        // CRLF output is tolerated.
        let (id, pretty) = parse_os_release("ID=\"centos\"\r\nPRETTY_NAME=\"CentOS Stream 9\"\r\n");
        assert_eq!(id.as_deref(), Some("centos"));
        assert_eq!(pretty.as_deref(), Some("CentOS Stream 9"));

        // Unquoted values work.
        let (id, _) = parse_os_release("ID=alpine\n");
        assert_eq!(id.as_deref(), Some("alpine"));

        // Missing keys, empty text, and blank values yield nothing.
        assert_eq!(parse_os_release(""), (None, None));
        assert_eq!(parse_os_release("NAME=\"BusyBox\"\n"), (None, None));
        let (id, pretty) = parse_os_release("ID=\"\"\nPRETTY_NAME=\"\"\n");
        assert_eq!(id, None);
        assert_eq!(pretty, None);
    }

    #[test]
    fn os_release_fields_land_in_the_payload_only_when_present() {
        // The collector section parse: ID/PRETTY_NAME become optional top
        // level fields; a missing --os-- section (BSD, busybox minimal)
        // omits both entirely instead of writing nulls.
        let with_os = parse_metrics_output("--os--\nID=ubuntu\nPRETTY_NAME=\"Ubuntu 22.04\"\n");
        assert_eq!(with_os["osId"], "ubuntu");
        assert_eq!(with_os["osPretty"], "Ubuntu 22.04");

        let without_os = parse_metrics_output("--ps--\n");
        assert!(without_os.get("osId").is_none(), "{without_os}");
        assert!(without_os.get("osPretty").is_none(), "{without_os}");

        // A section whose cat found nothing (both paths missing) stays out.
        let empty_section = parse_metrics_output("--os--\n");
        assert!(empty_section.get("osId").is_none());
        assert!(empty_section.get("osPretty").is_none());
    }

    // —— Process management ——————————————————————————

    const PROCESS_LIST_FIXTURE: &str = "\
  1234 1200 root        12.5  4.2 10-03:12:05 S /usr/sbin/nginx -c /etc/nginx/nginx.conf
   567    1 alice        8.0  1.1 5-01:00:00 R /usr/bin/python3 /opt/app/server.py
     9    1 postgres     2.3 12.8 30-12:00:00 S postgres: writer process
bad line here
";

    #[test]
    fn parses_full_process_list_rows() {
        let rows = parse_process_list(PROCESS_LIST_FIXTURE);
        assert_eq!(rows.len(), 3);
        assert_eq!(rows[0].pid, 1234);
        assert_eq!(rows[0].ppid, 1200);
        assert_eq!(rows[0].user, "root");
        assert_eq!(rows[0].cpu_percent, 12.5);
        assert_eq!(rows[0].mem_percent, 4.2);
        assert_eq!(rows[0].etime, "10-03:12:05");
        assert_eq!(rows[0].state, "S");
        assert_eq!(rows[0].command, "/usr/sbin/nginx -c /etc/nginx/nginx.conf");
        assert_eq!(rows[2].command, "postgres: writer process");
        // Malformed lines are skipped (bad pid, too few columns).
        assert!(parse_process_list("not-a-pid 1 u 1.0 1.0 1-00:00:00 R cmd\n").is_empty());
        assert!(parse_process_list("").is_empty());
    }

    #[test]
    fn process_list_rows_serialize_camel_case() {
        let value = serde_json::to_value(&parse_process_list(PROCESS_LIST_FIXTURE)[0]).unwrap();
        assert_eq!(value["pid"], 1234);
        assert_eq!(value["ppid"], 1200);
        assert_eq!(value["cpuPercent"], 12.5);
        assert_eq!(value["memPercent"], 4.2);
        assert_eq!(value["command"], "/usr/sbin/nginx -c /etc/nginx/nginx.conf");
    }

    /// Collector output with the fd / socket / tcp sections appended in the
    /// exact shapes the PROCESS_LIST_SCRIPT emits (Linux host, user can read
    /// fd dirs of pid 1234 but not 567 — the classic non-root case).
    const PROCESS_EXTRAS_FIXTURE: &str = concat!(
        "  1234 1200 root        12.5  4.2 10-03:12:05 S /usr/sbin/nginx\n",
        "   567    1 alice        8.0  1.1 5-01:00:00 R /usr/bin/python3 app\n",
        "--fds--\n",
        "1234 12\n",
        "567 3\n",
        "--sock--\n",
        "/proc/1234/fd/3\tsocket:[4026531001]\n",
        "/proc/1234/fd/4\tsocket:[4026531001]\n",
        "/proc/1234/fd/5\tsocket:[4026531002]\n",
        "/proc/567/fd/7\tsocket:[4026532001]\n",
        "--netp--\n",
        "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode\n",
        "   0: 0100007F:1F90 00000000:0000 0A 00000000:00000000 00:00000000 00000000     0        0 4026531001 1\n",
        "   1: 00000000:0050 00000000:0000 0A 00000000:00000000 00:00000000 00000000     0        0 4026531002 1\n",
        "   2: 0100007F:E1B4 0100007F:1F90 01 00000000:00000000 00:00000000 00000000  1000        0 4026539001 1\n",
        "   3: 00000000000000000000000000000000:07C7 00000000:0000 0A 00000000:00000000 00:00000000 00000000     0        0 4026532001 1\n"
    );

    #[test]
    fn fd_counts_are_parsed_and_attached() {
        let rows = parse_full_process_list(PROCESS_EXTRAS_FIXTURE);
        assert_eq!(rows[0].fd_count, Some(12));
        assert_eq!(rows[1].fd_count, Some(3));
        // Rows without a matching --fds-- entry stay None (macOS / unreadable).
        let bare = parse_full_process_list(PROCESS_LIST_FIXTURE);
        assert_eq!(bare[0].fd_count, None);
        assert!(bare[0].listen_ports.is_empty());
    }

    #[test]
    fn listening_ports_are_mapped_to_pids() {
        let rows = parse_full_process_list(PROCESS_EXTRAS_FIXTURE);
        // 0x1F90=8080 and 0x0050=80, deduped (two fds shared one socket) and
        // sorted; 0x07C7=1991 comes from the IPv6 table.
        assert_eq!(rows[0].listen_ports, vec![80, 8080]);
        assert_eq!(rows[1].listen_ports, vec![1991]);
    }

    #[test]
    fn non_listening_and_malformed_tcp_rows_are_skipped() {
        let inodes = parse_listening_inodes(
            "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode\n\
             \x20  0: 0100007F:1F90 00000000:0000 0A 00000000:00000000 00:00000000 00000000     0        0 4026531001 1\n\
             \x20  1: 0100007F:E1B4 0100007F:1F90 01 00000000:00000000 00:00000000 00000000  1000        0 4026539001 1\n",
        );
        assert_eq!(inodes.len(), 1);
        assert_eq!(inodes[&4026531001], 8080);
        assert!(parse_listening_inodes("").is_empty());
    }

    #[test]
    fn listening_ports_are_capped_and_fd_socket_lines_tolerate_junk() {
        // 20 distinct listening sockets on one pid -> capped at 16.
        let mut netp = String::new();
        for index in 0..20u16 {
            netp.push_str(&format!(
                "   {index}: 00000000:{:04X} 00000000:0000 0A 00000000:00000000 00:00000000 00000000     0        0 {} 1\n",
                10_000 + index,
                5000 + index
            ));
        }
        let inodes_by_pid = parse_fd_socket_inodes(
            (0..20u64)
                .map(|i| format!("/proc/9/fd/{i}\tsocket:[{}]\n", 5000 + i))
                .collect::<String>()
                .as_str(),
        );
        let rows = attach_process_extras(
            parse_process_list("  9 1 root 1.0 1.0 0-01 S init\n"),
            &parse_fd_counts("9 40\n"),
            &inodes_by_pid,
            &parse_listening_inodes(&netp),
        );
        assert_eq!(rows[0].listen_ports.len(), PROCESS_PORTS_MAX);

        // Junk lines in the find dump are ignored.
        assert!(parse_fd_socket_inodes("garbage\n/proc/x/fd/1\tsocket:[abc]\n").is_empty());
        assert!(parse_fd_counts("not-a-pid 3\n").is_empty());
    }

    #[test]
    fn kill_requests_are_validated_and_rendered() {
        assert_eq!(kill_command(1234, 15).unwrap(), "kill -TERM 1234");
        assert_eq!(kill_command(1234, 9).unwrap(), "kill -KILL 1234");
        assert_eq!(kill_command(42, 1).unwrap(), "kill -HUP 42");
        assert_eq!(kill_command(42, 2).unwrap(), "kill -INT 42");
        // init / pid 0 and unsupported signals are refused.
        assert!(kill_command(1, 15).is_err());
        assert!(kill_command(0, 9).is_err());
        assert!(kill_command(1234, 19).is_err());
    }

    // —— GPU / NPU sections（Task P1-4）——————————————————
}
