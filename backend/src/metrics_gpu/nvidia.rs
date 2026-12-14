//! NVIDIA `nvidia-smi` CSV parsing (vendored out of `metrics_gpu.rs` so the
//! module root stays inside the source-line budget). No I/O: the collector
//! script lives in the root and the fixtures in `metrics_gpu_tests.rs`.

use super::{
    marker_section, mib_bytes, optional_string, parse_optional_f64, parse_optional_u64,
    split_csv_row, GpuInfo, GpuProcess,
};

/// Parses `nvidia-smi --query-gpu` + `--query-compute-apps` output into one
/// [`GpuInfo`] per GPU, with compute processes joined by uuid.
pub(super) fn parse(output: &str) -> Vec<GpuInfo> {
    let mut gpus: Vec<GpuInfo> = Vec::new();
    for row in marker_section(output, "GPU_CSV_BEGIN", "GPU_CSV_END").lines() {
        let fields = split_csv_row(row);
        if fields.len() < 14 {
            continue;
        }
        let Ok(index) = fields[0].parse::<u64>() else {
            continue;
        };
        let uuid = fields[1].clone();
        if uuid.is_empty() {
            continue;
        }
        gpus.push(GpuInfo {
            index,
            vendor: "nvidia".to_string(),
            uuid,
            name: fields[2].clone(),
            driver: optional_string(&fields[3]),
            temperature: parse_optional_f64(&fields[4]),
            utilization: parse_optional_f64(&fields[5]),
            mem_util: parse_optional_f64(&fields[6]),
            total_mem: parse_optional_u64(&fields[7]).map(mib_bytes),
            used_mem: parse_optional_u64(&fields[8]).map(mib_bytes),
            free_mem: parse_optional_u64(&fields[9]).map(mib_bytes),
            power_draw: parse_optional_f64(&fields[10]),
            power_limit: parse_optional_f64(&fields[11]),
            fan: parse_optional_f64(&fields[12]),
            pstate: optional_string(&fields[13]),
            // `--query-compute-apps` below fills the real process list.
            processes_tracked: true,
            processes: Vec::new(),
        });
    }
    for row in marker_section(output, "GPU_PROCESS_CSV_BEGIN", "GPU_PROCESS_CSV_END").lines() {
        let fields = split_csv_row(row);
        if fields.len() < 4 {
            continue;
        }
        let uuid = fields[0].clone();
        let Ok(pid) = fields[1].parse::<u64>() else {
            continue;
        };
        // `query-compute-apps` reports the physical GPU uuid, or a
        // `GPU-uuid/instance` path under MIG — match both.
        let target = gpus.iter_mut().find(|gpu| {
            gpu.uuid == uuid
                || uuid
                    .strip_prefix(gpu.uuid.as_str())
                    .is_some_and(|rest| rest.starts_with('/'))
        });
        if let Some(gpu) = target {
            gpu.processes.push(GpuProcess {
                uuid,
                pid,
                mem: parse_optional_u64(&fields[2]).map(mib_bytes),
                name: fields[3..].join(", "),
            });
        }
    }
    gpus
}
