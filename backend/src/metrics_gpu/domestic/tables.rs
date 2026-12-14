//! Table, JSON and CSV parsers for domestic accelerator SMI tools.

use crate::metrics::metrics_gpu::{split_csv_row, GpuInfo};
use serde_json::Value;

use super::units::{
    base, clean_identity, finish_memory, is_bus_id, leading_f64, memory_pair, parse_power_watts,
    parse_size, percent_values, table_cells, token_number, watt_values, MIB,
};

/// Moore Threads `mthreads-gmi` and Biren's table fallback share one compact
/// row shape:
/// `0  MTT S2000 |00000000:03:00.0 |0%  4MiB(16384MiB)`
/// with temperature on the following `Physical |8x(8x) |51C NO` line.
pub(crate) fn parse_compact(section: &str, vendor: &str) -> Vec<GpuInfo> {
    let driver = section
        .lines()
        .find_map(|line| line.split("Driver Version:").nth(1))
        .map(|rest| rest.split_whitespace().next().unwrap_or("").to_string())
        .filter(|value| !value.is_empty() && !value.eq_ignore_ascii_case("n/a"));
    let lines: Vec<&str> = section.lines().collect();
    let mut devices = Vec::new();
    let mut index = 0;
    while index < lines.len() {
        let Some(mut gpu) = compact_row(lines[index], vendor, devices.len() as u64) else {
            index += 1;
            continue;
        };
        gpu.driver = driver.clone();
        let mut next = index + 1;
        while next < lines.len()
            && compact_row(lines[next], vendor, 0).is_none()
            && !lines[next].trim_start().starts_with("Processes:")
        {
            if gpu.temperature.is_none() {
                gpu.temperature = token_number(lines[next], 'C');
            }
            next += 1;
        }
        devices.push(gpu);
        index = next;
    }
    devices
}

fn compact_row(line: &str, vendor: &str, index: u64) -> Option<GpuInfo> {
    let mut columns = line.split('|');
    let head = columns.next()?;
    let bus_cell = columns.next().unwrap_or("");
    let detail = columns.next()?;
    let tokens: Vec<&str> = head.split_whitespace().collect();
    let _row_index = tokens.first()?.parse::<u64>().ok()?;
    let name = tokens[1..].join(" ");
    if name.is_empty() {
        return None;
    }
    let (used, total) = memory_pair(detail)?;
    let bus = bus_cell.split_whitespace().find(|token| is_bus_id(token));
    let uuid = bus
        .map(|bus| format!("{vendor}:{bus}"))
        .unwrap_or_else(|| format!("{vendor}:{index}"));
    let mut gpu = base(vendor, index, uuid, name);
    gpu.utilization = token_number(detail, '%');
    finish_memory(&mut gpu, Some(used), Some(total));
    Some(gpu)
}

/// DCU `hy-smi`: JSON first (stable structured keys), then the
/// rocm-smi-style concise table, then the HSMI `|` table.
pub(crate) fn parse_hygon(section: &str) -> Vec<GpuInfo> {
    if let Some(devices) = parse_hygon_json(section) {
        return devices;
    }
    let concise = parse_hygon_concise(section);
    if !concise.is_empty() {
        return concise;
    }
    parse_hygon_hsmi(section)
}

fn parse_hygon_json(section: &str) -> Option<Vec<GpuInfo>> {
    let value: Value = serde_json::from_str(section.trim()).ok()?;
    // DTK versions and wrapper scripts expose three shapes: `{"card0":…}`,
    // `{"card_0":…}` (newer, sometimes with a `system` metadata object) and
    // a top-level array of card objects.
    let mut cards: Vec<(u64, &Value)> = if let Some(array) = value.as_array() {
        array
            .iter()
            .enumerate()
            .map(|(index, card)| (index as u64, card))
            .collect()
    } else {
        let object = value.as_object()?;
        object
            .iter()
            .filter_map(|(key, value)| {
                let index = key
                    .to_ascii_lowercase()
                    .strip_prefix("card")?
                    .trim_start_matches('_')
                    .parse::<u64>()
                    .ok()?;
                Some((index, value))
            })
            .collect()
    };
    cards.sort_by_key(|(index, _)| *index);
    let devices: Vec<GpuInfo> = cards
        .into_iter()
        .filter_map(|(index, card)| {
            let fields = card.as_object()?;
            if fields.is_empty() {
                return None;
            }
            let field = |needle: &str| {
                fields
                    .iter()
                    .find(|(key, _)| key.to_ascii_lowercase().contains(needle))
                    .map(|(_, value)| value)
            };
            let name = field("card series")
                .or_else(|| field("product name"))
                .or_else(|| field("card model"))
                .and_then(json_text)
                .unwrap_or_else(|| "DCU".to_string());
            let uuid = field("unique id")
                .and_then(json_text)
                .unwrap_or_else(|| format!("hygon:{index}"));
            let mut gpu = base("hygon", index, uuid, name);
            gpu.driver = field("driver version").and_then(json_text);
            gpu.temperature = field("sensor edge")
                .or_else(|| field("sensor junction"))
                .or_else(|| field("temperature"))
                .and_then(json_number);
            gpu.utilization = field("dcu use (%)")
                .or_else(|| field("hcu utilization"))
                .or_else(|| field("cu utilization"))
                .or_else(|| field("gpu use (%)"))
                .or_else(|| field("use (%)"))
                .and_then(json_number);
            gpu.power_draw = field("average graphics package power")
                .or_else(|| field("power (w"))
                .and_then(json_power_watts);
            gpu.power_limit = field("power cap").and_then(json_power_watts);
            let total =
                json_memory(fields, "total vram").or_else(|| json_memory(fields, "total memory"));
            let used =
                json_memory(fields, "used vram").or_else(|| json_memory(fields, "used memory"));
            finish_memory(&mut gpu, used, total);
            Some(gpu)
        })
        .collect();
    if devices.is_empty() {
        None
    } else {
        Some(devices)
    }
}

fn json_memory(fields: &serde_json::Map<String, Value>, needle: &str) -> Option<u64> {
    let (key, value) = fields
        .iter()
        .find(|(key, _)| key.to_ascii_lowercase().contains(needle))?;
    let amount = json_number(value)?;
    let lower = key.to_ascii_lowercase();
    let multiplier = if lower.contains("(gib)") || lower.contains("(gb)") || lower.contains("gib") {
        1024.0 * MIB as f64
    } else if lower.contains("(kib)") || lower.contains("(kb)") || lower.contains("kib") {
        1024.0
    } else if lower.contains("(b)") || lower.contains("bytes") {
        1.0
    } else {
        MIB as f64
    };
    Some((amount * multiplier).round() as u64)
}

fn json_number(value: &Value) -> Option<f64> {
    value
        .as_f64()
        .or_else(|| value.as_str().and_then(leading_f64))
}

fn json_power_watts(value: &Value) -> Option<f64> {
    value
        .as_f64()
        .or_else(|| value.as_str().and_then(parse_power_watts))
}

fn json_text(value: &Value) -> Option<String> {
    match value {
        Value::String(text) => clean_identity(Some(text)),
        Value::Number(number) => Some(number.to_string()),
        _ => None,
    }
}

/// `DCU Temp AvgPwr SCLK MCLK Fan Perf PwrCap VRAM% DCU% Mode` header +
/// whitespace rows; columns are looked up by header name so optional columns
/// (SCLK/MCLK) do not shift the mapping.
fn parse_hygon_concise(section: &str) -> Vec<GpuInfo> {
    let mut header: Option<Vec<String>> = None;
    let mut devices = Vec::new();
    for line in section.lines() {
        let tokens: Vec<&str> = line.split_whitespace().collect();
        if tokens.is_empty() {
            continue;
        }
        let lower: Vec<String> = tokens
            .iter()
            .map(|token| token.to_ascii_lowercase())
            .collect();
        if lower.iter().any(|token| token == "vram%")
            && lower.iter().any(|token| token == "dcu%" || token == "gpu%")
        {
            header = Some(lower);
            continue;
        }
        let Some(header) = header.as_ref() else {
            continue;
        };
        let Ok(index) = tokens[0].parse::<u64>() else {
            continue;
        };
        let cell = |name: &str| {
            header
                .iter()
                .position(|column| column == name)
                .and_then(|position| tokens.get(position))
                .copied()
        };
        let mut gpu = base("hygon", index, format!("hygon:{index}"), "DCU".to_string());
        gpu.temperature = cell("temp").and_then(leading_f64);
        gpu.power_draw = cell("avgpwr").and_then(leading_f64);
        gpu.power_limit = cell("pwrcap").and_then(leading_f64);
        gpu.fan = cell("fan").and_then(leading_f64);
        gpu.mem_util = cell("vram%").and_then(leading_f64);
        gpu.utilization = cell("dcu%").or_else(|| cell("gpu%")).and_then(leading_f64);
        devices.push(gpu);
    }
    devices
}

/// HSMI table variant: `| 0  K100-AI | 45C 120W | 32MiB / 65536MiB |`.
fn parse_hygon_hsmi(section: &str) -> Vec<GpuInfo> {
    let lines: Vec<&str> = section.lines().collect();
    let mut devices = Vec::new();
    for (line_index, line) in lines.iter().enumerate() {
        if !line.contains('/') {
            continue;
        }
        let cells = table_cells(line);
        let Some((index, name)) = cells.first().and_then(|cell| hsmi_head(cell)) else {
            continue;
        };
        let joined = cells.join(" ");
        let Some((used, total)) = memory_pair(&joined) else {
            continue;
        };
        let mut gpu = base(
            "hygon",
            devices.len() as u64,
            format!("hygon:{index}"),
            name,
        );
        gpu.temperature = token_number(&joined, 'C');
        gpu.power_draw = token_number(&joined, 'W');
        gpu.utilization = lines
            .get(line_index + 1)
            .and_then(|next| percent_values(next).last().copied());
        finish_memory(&mut gpu, Some(used), Some(total));
        devices.push(gpu);
    }
    devices
}

fn hsmi_head(cell: &str) -> Option<(u64, String)> {
    let tokens: Vec<&str> = cell.split_whitespace().collect();
    let index = tokens.first()?.parse::<u64>().ok()?;
    let name = tokens[1..].join(" ");
    if name.is_empty() {
        None
    } else {
        Some((index, name))
    }
}

/// MetaX `mx-smi`: nvidia-smi-style table whose identity row (index, name,
/// bus id, utilization) and memory row (`used / total MiB`, power, temp) may
/// be two separate lines; both carry the counters across tool versions.
#[derive(Default)]
struct MxPending {
    index: u64,
    name: String,
    bus: Option<String>,
    utilization: Option<f64>,
    power_draw: Option<f64>,
    power_limit: Option<f64>,
    temperature: Option<f64>,
    memory: Option<(u64, u64)>,
}

pub(crate) fn parse_metax(section: &str) -> Vec<GpuInfo> {
    let mut devices = Vec::new();
    let mut pending: Option<MxPending> = None;
    for line in section.lines() {
        let trimmed = line.trim();
        if !trimmed.starts_with('|') {
            continue;
        }
        if trimmed.contains('/') {
            if let Some(memory) = memory_pair(trimmed) {
                let mut card = pending.take().unwrap_or_else(|| MxPending {
                    index: devices.len() as u64,
                    name: "MetaX GPU".to_string(),
                    ..MxPending::default()
                });
                card.memory = Some(memory);
                fill_mx_from_line(&mut card, trimmed);
                push_mx(card, &mut devices);
                continue;
            }
        }
        if let Some(card) = metax_head(trimmed) {
            if let Some(previous) = pending.take() {
                if previous.memory.is_some() {
                    push_mx(previous, &mut devices);
                }
            }
            pending = Some(card);
        } else if let Some(card) = pending.as_mut() {
            fill_mx_from_line(card, trimmed);
        }
    }
    if let Some(card) = pending {
        if card.memory.is_some() {
            push_mx(card, &mut devices);
        }
    }
    devices
}

fn fill_mx_from_line(card: &mut MxPending, line: &str) {
    card.temperature = card.temperature.or_else(|| token_number(line, 'C'));
    card.utilization = card.utilization.or_else(|| token_number(line, '%'));
    if card.power_draw.is_none() {
        let watts = watt_values(line);
        card.power_draw = watts.first().copied();
        card.power_limit = watts.get(1).copied();
    }
}

fn push_mx(card: MxPending, devices: &mut Vec<GpuInfo>) {
    let index = devices.len() as u64;
    let uuid = card
        .bus
        .map(|bus| format!("metax:{bus}"))
        .unwrap_or_else(|| format!("metax:{}", card.index));
    let mut gpu = base("metax", index, uuid, card.name);
    gpu.temperature = card.temperature;
    gpu.utilization = card.utilization;
    gpu.power_draw = card.power_draw;
    gpu.power_limit = card.power_limit;
    let (used, total) = card.memory.unwrap_or((0, 0));
    if total > 0 {
        finish_memory(&mut gpu, Some(used), Some(total));
    }
    devices.push(gpu);
}

fn metax_head(line: &str) -> Option<MxPending> {
    let cells = table_cells(line);
    let tokens: Vec<&str> = cells.first()?.split_whitespace().collect();
    let index = tokens.first()?.parse::<u64>().ok()?;
    let mut words: Vec<&str> = tokens[1..].to_vec();
    while words
        .last()
        .is_some_and(|word| matches!(*word, "On" | "Off" | "N/A" | "Disabled"))
    {
        words.pop();
    }
    let name = words.join(" ");
    if name.is_empty() {
        return None;
    }
    let mut card = MxPending {
        index,
        name,
        bus: line
            .split_whitespace()
            .find(|token| is_bus_id(token))
            .map(str::to_string),
        ..MxPending::default()
    };
    fill_mx_from_line(&mut card, line);
    Some(card)
}

/// Biren `brsmi gpu --query-gpu=… --format=csv,noheader,nounits` (8 columns);
/// a plain-table output falls back to the shared compact-row parser.
pub(crate) fn parse_biren(section: &str) -> Vec<GpuInfo> {
    let mut devices = Vec::new();
    for row in section.lines() {
        let fields = split_csv_row(row);
        if fields.len() < 8 {
            continue;
        }
        let Ok(row_index) = fields[0].parse::<u64>() else {
            continue;
        };
        let bus = clean_identity(Some(&fields[3])).filter(|token| is_bus_id(token));
        let uuid = clean_identity(Some(&fields[2]))
            .or_else(|| bus.as_ref().map(|bus| format!("biren:{bus}")))
            .unwrap_or_else(|| format!("biren:{row_index}"));
        let name = clean_identity(Some(&fields[1])).unwrap_or_else(|| "Biren GPU".to_string());
        let mut gpu = base("biren", devices.len() as u64, uuid, name);
        gpu.utilization = leading_f64(&fields[4]);
        let used = parse_size(&fields[5]);
        let total = parse_size(&fields[6]);
        finish_memory(&mut gpu, used, total);
        gpu.temperature = leading_f64(&fields[7]);
        devices.push(gpu);
    }
    if devices.is_empty() {
        devices = parse_biren_table(section);
    }
    if devices.is_empty() {
        parse_compact(section, "biren")
    } else {
        devices
    }
}

/// `brsmi`'s default table is three lines per card: identity
/// (`| 0 Biren106B | bus | 0 |`), counters
/// (`| 30 P0 35W / 300W | 0MiB / 32512MiB | 0% Default |`), persistence.
fn parse_biren_table(section: &str) -> Vec<GpuInfo> {
    let mut devices = Vec::new();
    let mut pending: Option<(u64, String, Option<String>)> = None;
    for line in section.lines() {
        let trimmed = line.trim();
        if !trimmed.starts_with('|') {
            continue;
        }
        let cells = table_cells(trimmed);
        if cells.len() >= 2 && is_bus_id(&cells[1]) {
            let head: Vec<&str> = cells[0].split_whitespace().collect();
            if let Some(index) = head.first().and_then(|token| token.parse::<u64>().ok()) {
                let name = head[1..].join(" ");
                if !name.is_empty() {
                    pending = Some((index, name, Some(cells[1].clone())));
                    continue;
                }
            }
        }
        let joined = cells.join(" ");
        let Some((used, total)) = memory_pair(&joined) else {
            continue;
        };
        let (index, name, bus) = pending
            .take()
            .unwrap_or_else(|| (devices.len() as u64, "Biren GPU".to_string(), None));
        let uuid = bus
            .map(|bus| format!("biren:{bus}"))
            .unwrap_or_else(|| format!("biren:{index}"));
        let mut gpu = base("biren", devices.len() as u64, uuid, name);
        gpu.utilization = token_number(&joined, '%');
        // The default table writes the temperature as a bare number in the
        // first cell (`| 30  P0  35W / 300W | …`).
        gpu.temperature = token_number(&joined, 'C').or_else(|| {
            cells
                .first()
                .and_then(|cell| cell.split_whitespace().next())
                .and_then(leading_f64)
        });
        gpu.pstate = cells.first().and_then(|cell| {
            cell.split_whitespace()
                .nth(1)
                .filter(|token| {
                    token.starts_with('P') && token[1..].chars().all(|c| c.is_ascii_digit())
                })
                .map(str::to_string)
        });
        let watts = watt_values(&joined);
        gpu.power_draw = watts.first().copied();
        gpu.power_limit = watts.get(1).copied();
        finish_memory(&mut gpu, Some(used), Some(total));
        devices.push(gpu);
    }
    devices
}
