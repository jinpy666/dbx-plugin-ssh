//! Shared row/unit helpers for the domestic accelerator parsers.

use crate::metrics::metrics_gpu::GpuInfo;

pub(super) const MIB: u64 = 1024 * 1024;

/// Blank GPU row shared by every domestic parser; each vendor fills only the
/// counters its tool actually reports.
pub(super) fn base(vendor: &str, index: u64, uuid: String, name: String) -> GpuInfo {
    GpuInfo {
        index,
        vendor: vendor.to_string(),
        uuid,
        name,
        driver: None,
        temperature: None,
        utilization: None,
        mem_util: None,
        total_mem: None,
        used_mem: None,
        free_mem: None,
        power_draw: None,
        power_limit: None,
        fan: None,
        pstate: None,
        // Domestic SMI tables are not parsed for compute processes yet, so the
        // frontend shows "not collected" rather than "no processes".
        processes_tracked: false,
        processes: Vec::new(),
    }
}

pub(super) fn finish_memory(gpu: &mut GpuInfo, used: Option<u64>, total: Option<u64>) {
    gpu.used_mem = used;
    gpu.total_mem = total;
    gpu.free_mem = match (used, total) {
        (Some(used), Some(total)) => total.checked_sub(used),
        _ => None,
    };
}

/// PCI vendor ids verified against pci.ids. 0x1e52 is Tenstorrent, not
/// Biren, so it must never appear here; Biren is CLI-only (see module docs).
pub(super) fn vendor_for_pci(vendor: &str) -> Option<&'static str> {
    match vendor.trim().to_ascii_lowercase().as_str() {
        "0x1ed5" => Some("mthreads"),
        "0x1d94" => Some("hygon"),
        "0xcabc" => Some("cambricon"),
        "0x9999" => Some("metax"),
        "0x1e3e" => Some("iluvatar"),
        "0x1e36" => Some("enflame"),
        "0x0731" => Some("jingjia"),
        "0x6766" => Some("glenfly"),
        _ => None,
    }
}

pub(super) fn vendor_label(vendor: &str) -> &'static str {
    match vendor {
        "mthreads" => "Moore Threads",
        "hygon" => "DCU",
        "cambricon" => "MLU",
        "metax" => "MetaX GPU",
        "iluvatar" => "CoreX GPU",
        "biren" => "Biren GPU",
        "enflame" => "Enflame GCU",
        "jingjia" => "JM GPU",
        "glenfly" => "Glenfly",
        _ => "GPU",
    }
}

pub(super) fn lspci_name(line: &str) -> Option<String> {
    let parts: Vec<&str> = line.split('"').collect();
    let device = parts
        .get(5)
        .map(|part| part.trim())
        .filter(|part| !part.is_empty());
    let vendor = parts
        .get(3)
        .map(|part| part.trim())
        .filter(|part| !part.is_empty());
    device.or(vendor).map(str::to_string)
}

pub(super) fn table_cells(line: &str) -> Vec<String> {
    line.split('|')
        .map(|cell| cell.trim().to_string())
        .filter(|cell| !cell.is_empty())
        .collect()
}

pub(super) fn is_bus_id(token: &str) -> bool {
    token.contains(':')
        && token.contains('.')
        && token
            .chars()
            .all(|c| c.is_ascii_hexdigit() || c == ':' || c == '.')
}

/// Splits text into digit runs, letter runs and single separator tokens so
/// `4MiB`, `826 / 65536 MiB` and `57W` all decompose consistently.
pub(super) fn split_tokens(text: &str) -> Vec<String> {
    let mut tokens = Vec::new();
    let mut current = String::new();
    let mut digits = false;
    for c in text.chars() {
        let is_digit = c.is_ascii_digit() || c == '.';
        let is_alpha = c.is_ascii_alphabetic();
        if !is_digit && !is_alpha {
            if !current.is_empty() {
                tokens.push(std::mem::take(&mut current));
            }
            if !c.is_whitespace() {
                tokens.push(c.to_string());
            }
        } else {
            if !current.is_empty() && is_digit != digits {
                tokens.push(std::mem::take(&mut current));
            }
            digits = is_digit;
            current.push(c);
        }
    }
    if !current.is_empty() {
        tokens.push(current);
    }
    tokens
}

/// Filters out `N/A`, `[N/A]`, `[Not Supported]`, `none`, `-` and blanks so
/// two cards reporting `N/A` never collide on the same UUID or Vue list key.
pub(super) fn clean_identity(raw: Option<&str>) -> Option<String> {
    let value = raw?.trim();
    if value.is_empty()
        || value == "-"
        || value.eq_ignore_ascii_case("n/a")
        || value.eq_ignore_ascii_case("none")
        || (value.starts_with('[') && value.ends_with(']'))
    {
        None
    } else {
        Some(value.to_string())
    }
}

/// Memory unit → byte multiplier. Only multi-letter units count: a bare `K` /
/// `M` / `G` token is far more often a model-name fragment (`K100-AI` lexes
/// as `K` + `100`) than a real unit, and treating it as a unit would read
/// the card index as a memory size.
pub(super) fn unit_multiplier(unit: Option<&str>) -> Option<u64> {
    let Some(unit) = unit else {
        return Some(MIB);
    };
    match unit.to_ascii_lowercase().as_str() {
        "byte" | "bytes" => Some(1),
        "kb" | "kib" => Some(1024),
        "mb" | "mib" => Some(MIB),
        "gb" | "gib" => Some(1024 * MIB),
        "tb" | "tib" => Some(1024 * 1024 * MIB),
        _ => None,
    }
}

/// `used / total` (or `usedMiB(totalMiB)`) pair. When only the total carries
/// an explicit unit (e.g. `826 / 65536 MiB`), the preceding token must be `/`
/// so percentages like `96% 23308 MiB` are never mistaken for `used`.
pub(super) fn memory_pair(text: &str) -> Option<(u64, u64)> {
    let tokens = split_tokens(text);
    let mut sizes: Vec<(u64, usize, u64)> = Vec::new();
    for index in 0..tokens.len() {
        let Ok(value) = tokens[index].parse::<f64>() else {
            continue;
        };
        if let Some(multiplier) = tokens
            .get(index + 1)
            .and_then(|unit| unit_multiplier(Some(unit)))
        {
            sizes.push((
                (value * multiplier as f64).round() as u64,
                index,
                multiplier,
            ));
        }
    }
    match sizes.as_slice() {
        [] => None,
        [(total, index, multiplier)] => {
            if index
                .checked_sub(1)
                .and_then(|i| tokens.get(i))
                .map(String::as_str)
                != Some("/")
            {
                return None;
            }
            let used = index
                .checked_sub(2)
                .and_then(|before| tokens.get(before))
                .and_then(|token| token.parse::<f64>().ok())
                .map(|value| (value * *multiplier as f64).round() as u64)?;
            Some((used, *total))
        }
        [(used, _, _), (total, _, _), ..] => Some((*used, *total)),
    }
}

/// First size in text (used by the one-value KV rows such as `23308 MiB`).
pub(super) fn parse_size(text: &str) -> Option<u64> {
    let tokens = split_tokens(text);
    for index in 0..tokens.len() {
        let Ok(value) = tokens[index].parse::<f64>() else {
            continue;
        };
        if let Some(multiplier) = tokens
            .get(index + 1)
            .and_then(|unit| unit_multiplier(Some(unit)))
        {
            return Some((value * multiplier as f64).round() as u64);
        }
        let next_is_word = tokens
            .get(index + 1)
            .is_some_and(|next| next.chars().all(|c| c.is_ascii_alphabetic()));
        if !next_is_word {
            return Some((value * MIB as f64).round() as u64);
        }
    }
    None
}

pub(super) fn leading_f64(text: &str) -> Option<f64> {
    let trimmed = text.trim_start_matches(|c: char| !c.is_ascii_digit() && c != '-' && c != '.');
    let end = trimmed
        .find(|c: char| !c.is_ascii_digit() && c != '.' && c != '-')
        .unwrap_or(trimmed.len());
    trimmed[..end].parse().ok()
}

/// Parses a power value to watts, handling `W`, `mW` and `uW`/`µW` suffixes.
pub(super) fn parse_power_watts(text: &str) -> Option<f64> {
    let tokens = split_tokens(text);
    for index in 0..tokens.len() {
        let Ok(value) = tokens[index].parse::<f64>() else {
            continue;
        };
        let unit = tokens.get(index + 1).map(|u| u.to_ascii_lowercase());
        return match unit.as_deref() {
            Some("mw") => Some(value / 1000.0),
            Some("uw") => Some(value / 1_000_000.0),
            Some("µ" | "μ")
                if tokens
                    .get(index + 2)
                    .is_some_and(|u| u.eq_ignore_ascii_case("w")) =>
            {
                Some(value / 1_000_000.0)
            }
            Some("w") | None => Some(value),
            _ => Some(value),
        };
    }
    None
}

/// First `<number><suffix>` token in text (`51C`, `51°C`, `51℃`, `12%`, `75.0W`).
pub(super) fn token_number(text: &str, suffix: char) -> Option<f64> {
    let tokens = split_tokens(text);
    for index in 0..tokens.len() {
        let matched = tokens[index].eq_ignore_ascii_case(&suffix.to_string())
            || (suffix.eq_ignore_ascii_case(&'c') && tokens[index] == "℃");
        if !matched {
            continue;
        }
        let num_idx = if suffix.eq_ignore_ascii_case(&'c') && index >= 2 && tokens[index - 1] == "°"
        {
            index - 2
        } else if let Some(prev) = index.checked_sub(1) {
            prev
        } else {
            continue;
        };
        if let Some(value) = tokens.get(num_idx).and_then(|t| t.parse::<f64>().ok()) {
            return Some(value);
        }
    }
    None
}

pub(super) fn percent_values(text: &str) -> Vec<f64> {
    let tokens = split_tokens(text);
    let mut values = Vec::new();
    for index in 0..tokens.len() {
        if tokens[index] == "%" {
            if let Some(value) = index
                .checked_sub(1)
                .and_then(|before| tokens.get(before))
                .and_then(|token| token.parse::<f64>().ok())
            {
                values.push(value);
            }
        }
    }
    values
}

pub(super) fn watt_values(text: &str) -> Vec<f64> {
    let tokens = split_tokens(text);
    let mut values = Vec::new();
    for index in 0..tokens.len() {
        if tokens[index].eq_ignore_ascii_case("w") {
            if let Some(value) = index
                .checked_sub(1)
                .and_then(|before| tokens.get(before))
                .and_then(|token| token.parse::<f64>().ok())
            {
                values.push(value);
            }
        }
    }
    values
}
