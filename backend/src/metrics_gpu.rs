//! GPU / Ascend NPU accelerator overview sections for the metrics document
//! (IMPL_PLAN Task P1-4, issue #364). The shape mirrors [`crate::metrics`]:
//! one POSIX shell collector per accelerator family whose raw output is
//! wrapped in `BEGIN`/`END` marker lines, plus pure parser functions so
//! hand-written Linux fixtures drive the unit tests without a server.
//!
//! * NVIDIA (`nvidia`): `nvidia-smi --query-gpu` CSV (quote-aware: model
//!   names may contain commas) + `--query-compute-apps` processes joined
//!   onto their GPU by uuid (MIG `GPU-uuid/…` instance rows included).
//!   `N/A`, `[Not Supported]` and empty fields become JSON null.
//! * Domestic GPUs: one probe per vendor SMI tool, all `command -v` gated so
//!   a host without that vendor pays no extra command. Parsers live in
//!   [`domestic`]: Moore Threads `mthreads-gmi`, Hygon DCU `hy-smi`,
//!   Cambricon `cnmon`, MetaX `mx-smi`, Iluvatar `ixsmi`, Biren `brsmi` and
//!   Enflame `efsmi`. For any known PCI vendor not already covered by a CLI,
//!   DRM sysfs with an `lspci` model fallback fills in.
//! * Ascend NPU (`npu`): `npu-smi info` found on `PATH`, `/usr/local/bin`
//!   or the CANN driver tools directory; the `|`-separated table is parsed
//!   into per-chip devices keyed `ascend:{npu_index}:{chip_id}` (one card
//!   with several dies yields several devices), HBM preferred over Memory
//!   when the header says so, and a missing process table degrades to empty.

use russh::client::Handle;
use serde::Serialize;

use crate::exec::exec_plain;
use crate::ssh::SshClient;

#[path = "metrics_gpu/ascend.rs"]
mod ascend;
#[path = "metrics_gpu/domestic.rs"]
mod domestic;
#[path = "metrics_gpu/nvidia.rs"]
mod nvidia;

/// MiB per byte-count unit: `nvidia-smi --format=csv,nounits` memory columns,
/// npu-smi `*-Usage(MB)` columns and every domestic SMI memory column are
/// MiB; the JSON payload exposes byte counts so the frontend can reuse the
/// shared byte formatter directly.
const MIB: u64 = 1024 * 1024;

/// Read-only collector: defines POSIX `pick`, `bounded` (2s hard cap, `timeout
/// -k 1 2` when GNU coreutils supports `-k`, plain `timeout 2` otherwise,
/// background `sleep 2; kill -9` fallback) and `__dbx_over` (6s soft deadline
/// so slow/hung vendor tools stop probing early and preserve already-collected
/// GPU sections instead of tripping the outer 10s exec timeout).
pub fn gpu_overview_script() -> String {
    let mut script = String::from(concat!(
        "pick() { for c in \"$@\"; do if command -v \"$c\" >/dev/null 2>&1; then command -v \"$c\"; return 0; fi; if [ -x \"$c\" ]; then echo \"$c\"; return 0; fi; done; return 1; }\n",
        "__dbx_to=''; if command -v timeout >/dev/null 2>&1; then if timeout -k 1 1 true >/dev/null 2>&1; then __dbx_to='k'; else __dbx_to='t'; fi; fi\n",
        "bounded() { if [ \"$__dbx_to\" = 'k' ]; then timeout -k 1 2 \"$@\"; return $?; fi; if [ \"$__dbx_to\" = 't' ]; then timeout 2 \"$@\"; return $?; fi; \"$@\" & __dbx_p=$!; ( sleep 2; kill -9 \"$__dbx_p\" 2>/dev/null ) >/dev/null 2>&1 & __dbx_w=$!; wait \"$__dbx_p\"; __dbx_r=$?; kill \"$__dbx_w\" 2>/dev/null; return $__dbx_r; }\n",
        "__dbx_t0=$(date +%s 2>/dev/null || echo 0)\n",
        "__dbx_over() { __dbx_now=$(date +%s 2>/dev/null || echo 0); [ \"$__dbx_t0\" -gt 0 ] 2>/dev/null && [ $((__dbx_now - __dbx_t0)) -ge 6 ]; }\n",
        "if command -v nvidia-smi >/dev/null 2>&1; then ",
        "echo 'GPU_AVAILABLE 1'; ",
        "echo GPU_CSV_BEGIN; ",
        "bounded nvidia-smi --query-gpu=index,uuid,name,driver_version,temperature.gpu,utilization.gpu,utilization.memory,memory.total,memory.used,memory.free,power.draw,power.limit,fan.speed,pstate --format=csv,noheader,nounits 2>/dev/null; ",
        "echo GPU_CSV_END; ",
        "echo GPU_PROCESS_CSV_BEGIN; ",
        "bounded nvidia-smi --query-compute-apps=gpu_uuid,pid,used_gpu_memory,process_name --format=csv,noheader,nounits 2>/dev/null; ",
        "echo GPU_PROCESS_CSV_END; ",
        "else echo 'GPU_AVAILABLE 0'; fi\n",
    ));
    script.push_str(domestic::probe_script());
    script
}

/// Read-only collector: npu-smi probed on `PATH`, then the two well-known
/// absolute locations (the driver tools directory glob needs `-x` checks
/// because unmatched globs stay literal), then the CANN toolkit version from
/// the Ascend install-info files (toolkit, nnae, nnrt — first hit wins).
pub fn npu_overview_script() -> String {
    concat!(
        "npu_bin=''; ",
        "if command -v npu-smi >/dev/null 2>&1; then npu_bin='npu-smi'; ",
        "elif [ -x /usr/local/bin/npu-smi ]; then npu_bin='/usr/local/bin/npu-smi'; ",
        "else for p in /usr/local/Ascend/driver/tools/*/npu-smi; do ",
        "if [ -x \"$p\" ]; then npu_bin=\"$p\"; break; fi; done; fi; ",
        "if [ -n \"$npu_bin\" ]; then ",
        "echo 'NPU_AVAILABLE 1'; ",
        "echo NPU_SMI_BEGIN; ",
        "\"$npu_bin\" info 2>/dev/null; ",
        "echo NPU_SMI_END; ",
        "else echo 'NPU_AVAILABLE 0'; fi; ",
        "for f in /usr/local/Ascend/ascend_toolkit_install.info /usr/local/Ascend/ascend_nnae_install.info /usr/local/Ascend/ascend_nnrt_install.info; do ",
        "if [ -r \"$f\" ]; then ",
        "cann=$(awk -F= '/^version=/{print $2; exit}' \"$f\" 2>/dev/null); ",
        "if [ -z \"$cann\" ]; then cann=$(head -n 1 \"$f\" 2>/dev/null); fi; ",
        "if [ -n \"$cann\" ]; then echo \"NPU_CANN $cann\"; break; fi; fi; done",
    )
    .to_string()
}

/// Top-level GPU overview: `available` mirrors the `GPU_AVAILABLE` probe
/// line (or any successfully parsed device); `gpus` carries one entry per
/// physical accelerator with its compute processes attached.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GpuOverview {
    pub available: bool,
    pub gpus: Vec<GpuInfo>,
}

/// One physical GPU. Device identity is the uuid (stable across driver
/// reloads and unique under MIG); memory fields are byte counts.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GpuInfo {
    pub index: u64,
    /// `nvidia`, or the domestic vendor code (`mthreads`, `hygon`,
    /// `cambricon`, `metax`, `iluvatar`, `biren`, `enflame`, `jingjia`,
    /// `glenfly`). The frontend shows a badge for every non-NVIDIA value.
    pub vendor: String,
    pub uuid: String,
    pub name: String,
    pub driver: Option<String>,
    /// GPU temperature in degrees Celsius.
    pub temperature: Option<f64>,
    /// GPU utilization percent.
    pub utilization: Option<f64>,
    /// Memory-controller utilization percent (`utilization.memory`; most
    /// domestic tools do not expose it).
    pub mem_util: Option<f64>,
    pub total_mem: Option<u64>,
    pub used_mem: Option<u64>,
    pub free_mem: Option<u64>,
    /// Current board power draw in watts.
    pub power_draw: Option<f64>,
    /// Enforced power limit in watts (`[Not Supported]` on many boards).
    pub power_limit: Option<f64>,
    /// Fan speed percent (`[N/A]` on passively cooled boards).
    pub fan: Option<f64>,
    /// Performance state such as `P0` (max) or `P8` (idle).
    pub pstate: Option<String>,
    /// Whether this vendor's tool reports a compute-process list. `nvidia-smi`
    /// does; the domestic parsers currently do not, so their `processes` stays
    /// empty and the frontend must say "not collected" instead of "none
    /// running". Ascend NPUs parse processes and live in [`NpuDevice`].
    #[serde(default)]
    pub processes_tracked: bool,
    pub processes: Vec<GpuProcess>,
}

/// One compute process on a GPU, joined onto its card by uuid.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GpuProcess {
    pub uuid: String,
    pub pid: u64,
    /// GPU memory used by the process, in bytes.
    pub mem: Option<u64>,
    pub name: String,
}

/// Top-level Ascend overview. `cann` is the toolkit/nnae/nnrt version string
/// when an Ascend install-info file was readable.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NpuOverview {
    pub available: bool,
    pub cann: Option<String>,
    pub devices: Vec<NpuDevice>,
}

/// One NPU chip. Ascend exposes one-card-many-chip cards as repeated rows
/// under the same NPU index, so the device key pairs the NPU index with the
/// chip id (`ascend:{npu_index}:{chip_id}`). Memory fields are byte counts.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NpuDevice {
    pub device_key: String,
    pub npu_index: u64,
    pub chip_id: u64,
    /// Card model such as `910B4` or `310P3`.
    pub name: String,
    /// `OK` / `Warning` / `Error` as reported by npu-smi.
    pub health: Option<String>,
    /// Board power draw in watts.
    pub power: Option<f64>,
    /// Chip temperature in degrees Celsius.
    pub temperature: Option<f64>,
    /// AI Core utilization percent.
    pub aicore: Option<f64>,
    /// `hbm` when the header says HBM-Usage, `memory` otherwise.
    pub memory_label: Option<String>,
    pub used_mem: Option<u64>,
    pub total_mem: Option<u64>,
    pub processes: Vec<NpuProcess>,
}

/// One compute process on an NPU chip (joined by NPU index; the process
/// table's Device ID column carries the NPU index).
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NpuProcess {
    pub pid: u64,
    pub name: String,
    pub npu_index: u64,
    /// Device memory used by the process, in bytes.
    pub mem: Option<u64>,
}

/// Collects the GPU overview over a new exec channel (read-only). Inside the
/// script each vendor probe is capped at 2s and a 6s soft deadline stops
/// further probes early so partial results survive; 10s is the outer safety
/// cap on the SSH exec channel.
pub async fn collect_gpu_overview(handle: &Handle<SshClient>) -> Result<serde_json::Value, String> {
    let outcome = exec_plain(
        handle,
        &gpu_overview_script(),
        std::time::Duration::from_secs(10),
        &[],
    )
    .await?;
    Ok(parse_gpu_overview_output(&outcome.output))
}

/// Collects the Ascend NPU overview over a new exec channel (read-only).
pub async fn collect_npu_overview(handle: &Handle<SshClient>) -> Result<serde_json::Value, String> {
    let outcome = exec_plain(
        handle,
        &npu_overview_script(),
        std::time::Duration::from_secs(3),
        &[],
    )
    .await?;
    Ok(parse_npu_overview_output(&outcome.output))
}

/// Parses the GPU collector output into the `gpu` metrics section: NVIDIA
/// rows first, then domestic rows (CLI devices per vendor, merged with DRM
/// sysfs devices for any uncovered vendor). Pure so it can be unit-tested
/// without a server.
pub fn parse_gpu_overview_output(output: &str) -> serde_json::Value {
    let mut gpus = nvidia::parse(output);
    let start = gpus.len() as u64;
    gpus.extend(domestic::parse(output, start));
    let available = output.lines().any(|line| line.trim() == "GPU_AVAILABLE 1") || !gpus.is_empty();
    serde_json::to_value(GpuOverview { available, gpus }).unwrap_or_default()
}

/// Parses `npu-smi info` collector output into the `npu` metrics section.
/// Pure so it can be unit-tested without a server.
pub fn parse_npu_overview_output(output: &str) -> serde_json::Value {
    serde_json::to_value(ascend::parse(output)).unwrap_or_default()
}

/// Raw text between two marker lines. A missing `END` marker runs to the end
/// of the output; a missing `BEGIN` yields nothing. Marker lines are
/// compared trimmed so CRLF output still matches.
fn marker_section<'a>(output: &'a str, begin: &str, end: &str) -> &'a str {
    let mut start: Option<usize> = None;
    let mut cursor = 0;
    for line in output.split_inclusive('\n') {
        let trimmed = line.trim();
        if let Some(begin_offset) = start {
            if trimmed == end {
                return &output[begin_offset..cursor];
            }
        } else if trimmed == begin {
            start = Some(cursor + line.len());
        }
        cursor += line.len();
    }
    match start {
        Some(begin_offset) => &output[begin_offset..],
        None => "",
    }
}

/// Splits one CSV row on commas outside double quotes; a `""` pair inside a
/// quoted field collapses to a literal quote. nvidia-smi quotes the GPU name
/// when it contains a comma (`"NVIDIA GeForce RTX 3090, 24GB"`).
fn split_csv_row(row: &str) -> Vec<String> {
    let mut fields: Vec<String> = Vec::new();
    let mut current = String::new();
    let mut in_quotes = false;
    let mut chars = row.chars().peekable();
    while let Some(c) = chars.next() {
        if in_quotes {
            if c == '"' {
                if chars.peek() == Some(&'"') {
                    current.push('"');
                    chars.next();
                } else {
                    in_quotes = false;
                }
            } else {
                current.push(c);
            }
        } else if c == '"' {
            in_quotes = true;
        } else if c == ',' {
            fields.push(current.trim().to_string());
            current = String::new();
        } else {
            current.push(c);
        }
    }
    fields.push(current.trim().to_string());
    fields
}

/// nvidia-smi (and every domestic clone) marks unsupported counters as
/// `N/A`, `[N/A]`, `[Not Supported]`, `[Insufficient Permissions]` or an
/// empty field; all of them collapse to JSON null instead of failing the row.
fn is_unsupported(field: &str) -> bool {
    let value = field.trim();
    value.is_empty()
        || value.eq_ignore_ascii_case("n/a")
        || (value.starts_with('[') && value.ends_with(']'))
}

fn optional_string(field: &str) -> Option<String> {
    let value = field.trim();
    if is_unsupported(value) {
        None
    } else {
        Some(value.to_string())
    }
}

fn parse_optional_f64(field: &str) -> Option<f64> {
    if is_unsupported(field) {
        None
    } else {
        field.trim().parse::<f64>().ok()
    }
}

fn parse_optional_u64(field: &str) -> Option<u64> {
    if is_unsupported(field) {
        None
    } else {
        field.trim().parse::<u64>().ok()
    }
}

/// MiB column value to a byte count (see [`MIB`]).
fn mib_bytes(mib: u64) -> u64 {
    mib.saturating_mul(MIB)
}

#[cfg(test)]
#[path = "metrics_gpu/metrics_gpu_tests.rs"]
mod tests;
