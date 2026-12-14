//! Indented KV, XML and sysfs parsers for domestic accelerator SMI tools.

use crate::metrics::metrics_gpu::GpuInfo;

use super::units::{
    base, clean_identity, finish_memory, leading_f64, lspci_name, parse_power_watts, parse_size,
    vendor_for_pci, vendor_label, watt_values,
};

/// MLU `cnmon info`: `Card N` blocks with indented `Key : Value`
/// rows grouped by section headers (`Power`, `Physical Memory Usage`, …).
/// A bare `Card N` header with no populated fields is ignored.
pub(crate) fn parse_cambricon(section: &str) -> Vec<GpuInfo> {
    let mut devices: Vec<GpuInfo> = Vec::new();
    let mut current: Option<(GpuInfo, bool)> = None;
    let mut block = String::new();
    for line in section.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        if let Some(rest) = trimmed.strip_prefix("Card ") {
            if let Some(index) = rest
                .split_whitespace()
                .next()
                .and_then(|t| t.parse::<u64>().ok())
            {
                if let Some((gpu, populated)) = current.take() {
                    if populated {
                        devices.push(gpu);
                    }
                }
                current = Some((
                    base(
                        "cambricon",
                        devices.len() as u64,
                        format!("cambricon:{index}"),
                        "MLU".to_string(),
                    ),
                    false,
                ));
                block.clear();
                continue;
            }
        }
        let Some((gpu, populated)) = current.as_mut() else {
            continue;
        };
        let Some((key, value)) = trimmed.split_once(':') else {
            block = trimmed.to_string();
            continue;
        };
        let key = key.trim();
        let value = value.trim();
        let lower = block.to_ascii_lowercase();
        match key {
            "Product Name" => {
                if let Some(name) = clean_identity(Some(value)) {
                    gpu.name = name;
                    *populated = true;
                }
            }
            "UUID" => {
                if let Some(uuid) = clean_identity(Some(value)) {
                    gpu.uuid = uuid;
                    *populated = true;
                }
            }
            "Driver" => {
                gpu.driver = clean_identity(Some(value));
                if gpu.driver.is_some() {
                    *populated = true;
                }
            }
            "MLU Average" => {
                gpu.utilization = leading_f64(value);
                if gpu.utilization.is_some() {
                    *populated = true;
                }
            }
            "Board" | "Chip" if lower.contains("temperature") => {
                gpu.temperature = leading_f64(value);
                if gpu.temperature.is_some() {
                    *populated = true;
                }
            }
            "Total" if lower.contains("memory") => {
                gpu.total_mem = parse_size(value);
                if gpu.total_mem.is_some() {
                    *populated = true;
                }
            }
            "Used" if lower.contains("memory") => {
                gpu.used_mem = parse_size(value);
                if gpu.used_mem.is_some() {
                    *populated = true;
                }
            }
            "Usage" if lower.contains("power") => {
                let watts = watt_values(value);
                gpu.power_draw = watts.first().copied().or_else(|| parse_power_watts(value));
                gpu.power_limit = watts.get(1).copied();
                if gpu.power_draw.is_some() {
                    *populated = true;
                }
            }
            "Cap" if lower.contains("power") => {
                gpu.power_limit = parse_power_watts(value);
                if gpu.power_limit.is_some() {
                    *populated = true;
                }
            }
            _ => {}
        }
    }
    if let Some((gpu, populated)) = current {
        if populated {
            devices.push(gpu);
        }
    }
    for gpu in &mut devices {
        gpu.free_mem = match (gpu.used_mem, gpu.total_mem) {
            (Some(used), Some(total)) => total.checked_sub(used),
            _ => None,
        };
    }
    devices
}

/// CoreX `ixsmi -q -x`: one `<gpu id="bus">` XML block per card.
pub(crate) fn parse_iluvatar(section: &str) -> Vec<GpuInfo> {
    let mut devices = Vec::new();
    let mut rest = section;
    while let Some(start) = next_gpu_tag(rest) {
        let tail = &rest[start..];
        let end = tail.find("</gpu>").map_or(tail.len(), |offset| offset + 6);
        let block = &tail[..end];
        let index = xml_tag(block, "minor_number")
            .and_then(|value| value.parse::<u64>().ok())
            .unwrap_or(devices.len() as u64);
        let name = xml_tag(block, "product_name")
            .and_then(|v| clean_identity(Some(&v)))
            .unwrap_or_else(|| "CoreX GPU".to_string());
        let uuid = xml_tag(block, "uuid")
            .and_then(|v| clean_identity(Some(&v)))
            .unwrap_or_else(|| format!("iluvatar:{index}"));
        let mut gpu = base("iluvatar", devices.len() as u64, uuid, name);
        gpu.driver = xml_tag(block, "driver_version").and_then(|v| clean_identity(Some(&v)));
        gpu.utilization = xml_tag(block, "gpu_util").as_deref().and_then(leading_f64);
        gpu.temperature = xml_tag(block, "gpu_temp").as_deref().and_then(leading_f64);
        let total = xml_tag(block, "total").as_deref().and_then(parse_size);
        let used = xml_tag(block, "used").as_deref().and_then(parse_size);
        let power = xml_tag(block, "power_draw")
            .or_else(|| xml_tag(block, "gpu_power_draw"))
            .or_else(|| xml_tag(block, "board_power_draw"));
        gpu.power_draw = power.as_deref().and_then(parse_power_watts);
        gpu.power_limit = xml_tag(block, "current_gpu_power_limit")
            .or_else(|| xml_tag(block, "power_limit"))
            .as_deref()
            .and_then(parse_power_watts);
        gpu.pstate = xml_tag(block, "performance_state").and_then(|v| clean_identity(Some(&v)));
        finish_memory(&mut gpu, used, total);
        devices.push(gpu);
        rest = &tail[end..];
    }
    devices
}

fn next_gpu_tag(text: &str) -> Option<usize> {
    match (text.find("<gpu "), text.find("<gpu>")) {
        (Some(a), Some(b)) => Some(a.min(b)),
        (Some(a), None) => Some(a),
        (None, Some(b)) => Some(b),
        (None, None) => None,
    }
}

fn xml_tag(block: &str, tag: &str) -> Option<String> {
    let open = format!("<{tag}>");
    let start = block.find(&open)? + open.len();
    let close = format!("</{tag}>");
    let end = block[start..].find(&close)? + start;
    let value = block[start..end].trim();
    if value.is_empty() {
        None
    } else {
        Some(value.to_string())
    }
}

/// Enflame `efsmi -q -d DEVICE,POWER,TEMP,MEMORY,USAGE,PCIE`: `DEV ID N`
/// blocks with `Key : Value` rows.
pub(crate) fn parse_enflame(section: &str) -> Vec<GpuInfo> {
    let mut devices = Vec::new();
    let mut current: Option<GpuInfo> = None;
    for line in section.lines() {
        let trimmed = line.trim();
        if let Some(rest) = trimmed.strip_prefix("DEV ID") {
            if let Some(gpu) = current.take() {
                devices.push(gpu);
            }
            let index = rest.trim().parse::<u64>().unwrap_or(devices.len() as u64);
            current = Some(base(
                "enflame",
                devices.len() as u64,
                format!("enflame:{index}"),
                "Enflame GCU".to_string(),
            ));
            continue;
        }
        let Some(gpu) = current.as_mut() else {
            continue;
        };
        let Some((key, value)) = trimmed.split_once(':') else {
            continue;
        };
        match key.trim() {
            "Dev Name" => {
                if let Some(name) = clean_identity(Some(value)) {
                    gpu.name = name;
                }
            }
            "Dev UUID" => {
                if let Some(uuid) = clean_identity(Some(value)) {
                    gpu.uuid = uuid;
                }
            }
            "GCU Usage" => gpu.utilization = leading_f64(value),
            "Used Size" | "Mem Usage" => gpu.used_mem = parse_size(value),
            "Total Size" | "Mem Size" => gpu.total_mem = parse_size(value),
            "GCU Temp" => gpu.temperature = leading_f64(value),
            "Cur Power" => gpu.power_draw = parse_power_watts(value),
            "Power Capa" => gpu.power_limit = parse_power_watts(value),
            _ => {}
        }
    }
    if let Some(gpu) = current {
        devices.push(gpu);
    }
    for gpu in &mut devices {
        gpu.free_mem = match (gpu.used_mem, gpu.total_mem) {
            (Some(used), Some(total)) => total.checked_sub(used),
            _ => None,
        };
    }
    devices
}

/// DRM sysfs fallback: `DRM_*` KV lines per card, one block per card.
pub(crate) fn parse_drm(output: &str) -> Vec<GpuInfo> {
    let mut devices = Vec::new();
    for chunk in output.split("DRM_GPU_BEGIN").skip(1) {
        let body = chunk.split("DRM_GPU_END").next().unwrap_or(chunk);
        let mut vendor = None;
        let mut addr = None;
        let mut name = None;
        let mut busy = None;
        let mut used = None;
        let mut total = None;
        let mut temperature = None;
        let mut power = None;
        for line in body.lines() {
            let Some((key, value)) = line.trim().split_once(' ') else {
                continue;
            };
            let value = value.trim();
            match key {
                "DRM_VENDOR" => vendor = Some(value.to_string()),
                "DRM_ADDR" => addr = Some(value.to_string()),
                "DRM_BUSY" => busy = leading_f64(value),
                "DRM_VRAM_USED" => used = value.parse::<u64>().ok(),
                "DRM_VRAM_TOTAL" => total = value.parse::<u64>().ok(),
                "DRM_TEMP" => temperature = value.parse::<f64>().ok().map(|raw| raw / 1000.0),
                "DRM_POWER" => power = value.parse::<f64>().ok().map(|raw| raw / 1_000_000.0),
                "DRM_LSPCI" => name = lspci_name(value),
                _ => {}
            }
        }
        let Some(code) = vendor.as_deref().and_then(vendor_for_pci) else {
            continue;
        };
        let uuid = addr
            .map(|addr| format!("drm:{addr}"))
            .unwrap_or_else(|| format!("drm:{}", devices.len()));
        let name = name.unwrap_or_else(|| vendor_label(code).to_string());
        let mut gpu = base(code, devices.len() as u64, uuid, name);
        gpu.utilization = busy;
        gpu.temperature = temperature;
        gpu.power_draw = power;
        finish_memory(&mut gpu, used, total);
        devices.push(gpu);
    }
    devices
}
