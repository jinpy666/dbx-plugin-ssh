//! Ascend `npu-smi info` parsing (vendored out of `metrics_gpu.rs` so the
//! module root stays inside the source-line budget). No I/O: the collector
//! script lives in the root and the fixtures in `metrics_gpu_tests.rs`.

use super::{marker_section, mib_bytes, optional_string, NpuDevice, NpuOverview, NpuProcess};

/// Parses `npu-smi info` collector output into the `npu` metrics section.
pub(super) fn parse(output: &str) -> NpuOverview {
    let available = output.lines().any(|line| line.trim() == "NPU_AVAILABLE 1");
    let cann = output.lines().find_map(|line| {
        line.trim()
            .strip_prefix("NPU_CANN ")
            .map(str::trim)
            .filter(|version| !version.is_empty())
            .map(str::to_string)
    });
    let mut devices: Vec<NpuDevice> = Vec::new();
    let mut card: Option<CardState> = None;
    let mut hbm = false;
    let mut in_process_table = false;
    for line in marker_section(output, "NPU_SMI_BEGIN", "NPU_SMI_END").lines() {
        let trimmed = line.trim();
        // Separator rows (`+---+---+`, `+===+===+`) carry no `|` cell body.
        if trimmed.is_empty() || !trimmed.contains('|') {
            continue;
        }
        let cells = pipe_cells(trimmed);
        if cells.is_empty() {
            continue;
        }
        if is_chip_header(&cells) {
            // HBM preferred: only 910-class boards expose an HBM column.
            hbm = cells
                .iter()
                .any(|cell| cell.to_ascii_uppercase().contains("HBM"));
            continue;
        }
        if is_card_header(&cells) {
            card = None;
            in_process_table = false;
            continue;
        }
        if cells
            .iter()
            .any(|cell| cell.to_ascii_lowercase().contains("process"))
        {
            in_process_table = true;
            continue;
        }
        if in_process_table {
            if let Some((pid, name, npu_index, mem)) = parse_npu_process_row(&cells) {
                if let Some(device) = devices
                    .iter_mut()
                    .find(|device| device.npu_index == npu_index)
                {
                    device.processes.push(NpuProcess {
                        pid,
                        name,
                        npu_index,
                        mem,
                    });
                }
            }
            continue;
        }
        let head: Vec<&str> = cells[0].split_whitespace().collect();
        let Some(first) = head.first().and_then(|token| token.parse::<u64>().ok()) else {
            continue;
        };
        // Chip rows come in two layouts: the classic `| 0 0 |` (NPU index +
        // chip id) and the 24.x layout whose first cell only repeats the NPU
        // index while the second cell is the Bus-Id. A card row always has a
        // non-numeric model name in its second token.
        let chip_id = if head.len() >= 2 {
            head[1].parse::<u64>().ok()
        } else if cells.get(1).is_some_and(|cell| cell.contains(':')) {
            Some(
                devices
                    .iter()
                    .filter(|device| device.npu_index == first)
                    .count() as u64,
            )
        } else {
            None
        };
        if chip_id.is_none() {
            // Card row: `NPU Name | Health | Power(W) Temp(C) Huge-Flash(T)`.
            card = Some(CardState {
                name: head[1..].join(" "),
                health: optional_string(&cells[1]),
                power: detail_tokens(&cells)
                    .first()
                    .and_then(|token| token.parse::<f64>().ok()),
                temperature: detail_tokens(&cells)
                    .get(1)
                    .and_then(|token| token.parse::<f64>().ok()),
            });
        } else {
            // Chip row: `| 0 0 |` (old) or `| 0 | 0000:C1:00.0 |` (24.x).
            let Some(chip_id) = chip_id else {
                continue;
            };
            let state = card.as_ref();
            let detail = detail_tokens(&cells);
            // 24.x detail columns are `Aicore Huge-Flash / Cap HBM / Cap`;
            // the last slash pair is the memory users care about.
            let memory = last_slash_pair(&detail);
            devices.push(NpuDevice {
                device_key: format!("ascend:{}:{}", first, chip_id),
                npu_index: first,
                chip_id,
                name: state.map_or_else(String::new, |state| state.name.clone()),
                health: state.and_then(|state| state.health.clone()),
                power: state.and_then(|state| state.power),
                temperature: state.and_then(|state| state.temperature),
                aicore: detail.first().and_then(|token| token.parse::<f64>().ok()),
                memory_label: Some(if hbm { "hbm" } else { "memory" }.to_string()),
                used_mem: memory.and_then(|(used, _)| used).map(mib_bytes),
                total_mem: memory.and_then(|(_, total)| total).map(mib_bytes),
                processes: Vec::new(),
            });
        }
    }
    NpuOverview {
        available,
        cann,
        devices,
    }
}

/// Card-level values shared by every chip of one physical card (parsed once
/// per card row, reused for each following chip row). The NPU index itself
/// comes from the chip row's first column, which npu-smi keeps in sync.
struct CardState {
    name: String,
    health: Option<String>,
    power: Option<f64>,
    temperature: Option<f64>,
}

/// Trims the outer pipe columns of one npu-smi table row into cells
/// (`| a | b |` becomes `["a", "b"]`).
fn pipe_cells(line: &str) -> Vec<String> {
    let columns: Vec<&str> = line.split('|').collect();
    if columns.len() < 3 {
        return Vec::new();
    }
    columns[1..columns.len() - 1]
        .iter()
        .map(|cell| cell.trim().to_string())
        .collect()
}

/// Device-table header first row (`| NPU Name | Health | Power… |`).
fn is_card_header(cells: &[String]) -> bool {
    cells.first().is_some_and(|first| {
        let tokens: Vec<&str> = first.split_whitespace().collect();
        tokens.contains(&"NPU") && tokens.contains(&"Name")
    })
}

/// Device-table header second row (`| Chip Device | Bus-Id | Aicore… |`).
fn is_chip_header(cells: &[String]) -> bool {
    cells.first().is_some_and(|first| {
        let tokens: Vec<&str> = first.split_whitespace().collect();
        tokens.contains(&"Chip") && tokens.contains(&"Device")
    })
}

/// Whitespace tokens of a table row's detail column (the last one).
fn detail_tokens(cells: &[String]) -> Vec<&str> {
    cells
        .get(2)
        .map(|cell| cell.split_whitespace().collect())
        .unwrap_or_default()
}

/// `used / total` pair around the last slash token of a detail column.
/// Older rows carry one pair (memory); 24.x rows carry Huge-Flash first and
/// HBM second, so the last pair is the one to surface.
fn last_slash_pair(tokens: &[&str]) -> Option<(Option<u64>, Option<u64>)> {
    let position = tokens.iter().rposition(|token| *token == "/")?;
    if position == 0 {
        return None;
    }
    let used = tokens[position - 1].parse::<u64>().ok();
    let total = tokens
        .get(position + 1)
        .and_then(|token| token.parse::<u64>().ok());
    Some((used, total))
}

/// One process-table data row: pid first, memory last, NPU id second to
/// last, everything between is the (multi-token) process name.
fn parse_npu_process_row(cells: &[String]) -> Option<(u64, String, u64, Option<u64>)> {
    // 24.x process table: `| NPU Chip | Process id | Name | Memory(MB) |`;
    // its first cell carries the NPU index plus the chip id.
    if cells.len() >= 4 {
        let head: Vec<&str> = cells[0].split_whitespace().collect();
        if head.len() == 2 {
            let npu_index = head[0].parse::<u64>().ok()?;
            let pid = cells[1].parse::<u64>().ok()?;
            let name = cells[2].clone();
            let mem = cells[3].parse::<u64>().ok().map(mib_bytes);
            return Some((pid, name, npu_index, mem));
        }
    }
    let flattened = cells.join(" ");
    let tokens: Vec<&str> = flattened.split_whitespace().collect();
    if tokens.len() < 3 {
        return None;
    }
    let pid = tokens[0].parse::<u64>().ok()?;
    let mem = tokens[tokens.len() - 1].parse::<u64>().ok().map(mib_bytes);
    let npu_index = tokens[tokens.len() - 2].parse::<u64>().ok()?;
    let name = tokens[1..tokens.len() - 2].join(" ");
    Some((pid, name, npu_index, mem))
}
