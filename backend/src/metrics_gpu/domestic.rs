//! Domestic accelerator detection (issue #364). Each vendor SMI tool gets a
//! `command -v` gated section; parsing is split by real output shape:
//! compact tables (Moore Threads, Biren fallback), concise tables/JSON
//! (DCU), indented KV blocks (MLU, Enflame), nvidia-smi-style
//! two-line tables (MetaX), XML (CoreX) and query CSV (Biren).
//!
//! When no vendor CLI produced a device the collector falls back to Linux
//! DRM sysfs: PCI vendor ids verified against pci.ids select the vendor, and
//! `lspci -mm` supplies a model name. Biren's PCI id is deliberately not in
//! the sysfs map — pci.ids has no Biren entry, and 0x1e52 belongs to
//! Tenstorrent (cloudpods uses 0x1ee0, also unregistered), so Biren is
//! detected through `brsmi` only.

use super::{marker_section, GpuInfo};

#[path = "domestic/kv.rs"]
mod kv;
#[path = "domestic/tables.rs"]
mod tables;
#[path = "domestic/units.rs"]
mod units;

pub(super) use kv::{parse_cambricon, parse_drm, parse_enflame, parse_iluvatar};
pub(super) use tables::{parse_biren, parse_compact, parse_hygon, parse_metax};

/// One POSIX `sh` probe block. Assumes `pick`, `bounded` and `__dbx_over` are
/// defined by `gpu_overview_script()`. Each tool is invoked only when found on
/// `PATH` or at a known install path, skipped once the 6s soft deadline has
/// elapsed so already-collected GPU output is never lost to the outer timeout,
/// and vendors covered by a CLI are skipped in the DRM sysfs loop so `lspci`
/// is never wasted on already-covered cards.
pub(super) fn probe_script() -> &'static str {
    r#"
__dbx_seen=''
if ! __dbx_over; then mt=$(pick mthreads-gmi); if [ -n "$mt" ]; then echo 'GPU_AVAILABLE 1'; echo MT_GPU_BEGIN; out=$(bounded "$mt" 2>/dev/null); if [ -n "$out" ]; then __dbx_seen="$__dbx_seen 0x1ed5"; printf '%s\n' "$out"; fi; echo MT_GPU_END; fi; fi
if ! __dbx_over; then hy=$(pick hy-smi /opt/hyhal/bin/hy-smi); if [ -n "$hy" ]; then echo 'GPU_AVAILABLE 1'; echo HY_GPU_BEGIN; out=$(bounded "$hy" --showid --showproductname --showuniqueid --showmeminfo vram --showuse --showtemp --showpower --json 2>/dev/null); case "$out" in *card*|*Card*) ;; *) if ! __dbx_over; then out=$(bounded "$hy" 2>/dev/null); fi ;; esac; if [ -n "$out" ]; then __dbx_seen="$__dbx_seen 0x1d94"; printf '%s\n' "$out"; fi; echo HY_GPU_END; fi; fi
if ! __dbx_over; then cn=$(pick cnmon /usr/local/bin/cnmon); if [ -n "$cn" ]; then echo 'GPU_AVAILABLE 1'; echo CN_GPU_BEGIN; out=$(bounded "$cn" info 2>/dev/null); if [ -n "$out" ]; then __dbx_seen="$__dbx_seen 0xcabc"; printf '%s\n' "$out"; fi; echo CN_GPU_END; fi; fi
if ! __dbx_over; then mx=$(pick mx-smi /opt/mxdriver/bin/mx-smi /opt/maca/bin/mx-smi); if [ -n "$mx" ]; then echo 'GPU_AVAILABLE 1'; echo MX_GPU_BEGIN; out=$(bounded "$mx" 2>/dev/null); if [ -n "$out" ]; then __dbx_seen="$__dbx_seen 0x9999"; printf '%s\n' "$out"; fi; echo MX_GPU_END; fi; fi
if ! __dbx_over; then ix=$(pick ixsmi /usr/local/corex/bin/ixsmi); if [ -n "$ix" ]; then echo 'GPU_AVAILABLE 1'; echo IX_GPU_BEGIN; out=$(bounded "$ix" -q -x 2>/dev/null); if [ -z "$out" ] && ! __dbx_over; then out=$(bounded "$ix" 2>/dev/null); fi; if [ -n "$out" ]; then __dbx_seen="$__dbx_seen 0x1e3e"; printf '%s\n' "$out"; fi; echo IX_GPU_END; fi; fi
if ! __dbx_over; then br=$(pick brsmi); if [ -n "$br" ]; then echo 'GPU_AVAILABLE 1'; echo BR_GPU_BEGIN; out=$(bounded "$br" gpu --query-gpu=index,name,uuid,pci.bus_id,utilization.gpu,memory.used,memory.total,temperature.gpu --format=csv,noheader,nounits 2>/dev/null); if [ -z "$out" ] && ! __dbx_over; then out=$(bounded "$br" 2>/dev/null); fi; printf '%s\n' "$out"; echo BR_GPU_END; fi; fi
if ! __dbx_over; then ef=$(pick efsmi); if [ -n "$ef" ]; then echo 'GPU_AVAILABLE 1'; echo EF_GPU_BEGIN; out=$(bounded "$ef" -q -d DEVICE,POWER,TEMP,MEMORY,USAGE,PCIE 2>/dev/null); if [ -n "$out" ]; then __dbx_seen="$__dbx_seen 0x1e36"; printf '%s\n' "$out"; fi; echo EF_GPU_END; fi; fi
for d in /sys/class/drm/card*/device; do
  __dbx_over && break
  [ -r "$d/vendor" ] || continue
  v=$(cat "$d/vendor" 2>/dev/null)
  case "$v" in 0x1ed5|0x1d94|0xcabc|0x9999|0x1e3e|0x1e36|0x0731|0x6766) ;; *) continue ;; esac
  addr=$(sed -n 's/^PCI_SLOT_NAME=//p' "$d/uevent" 2>/dev/null)
  echo 'GPU_AVAILABLE 1'
  echo DRM_GPU_BEGIN
  echo "DRM_VENDOR $v"
  echo "DRM_ADDR $addr"
  [ -r "$d/gpu_busy_percent" ] && echo "DRM_BUSY $(cat "$d/gpu_busy_percent" 2>/dev/null)"
  [ -r "$d/mem_info_vram_used" ] && echo "DRM_VRAM_USED $(cat "$d/mem_info_vram_used" 2>/dev/null)"
  [ -r "$d/mem_info_vram_total" ] && echo "DRM_VRAM_TOTAL $(cat "$d/mem_info_vram_total" 2>/dev/null)"
  for h in "$d"/hwmon/hwmon*; do
    [ -d "$h" ] || continue
    [ -r "$h/temp1_input" ] && echo "DRM_TEMP $(cat "$h/temp1_input" 2>/dev/null)"
    [ -r "$h/power1_average" ] && echo "DRM_POWER $(cat "$h/power1_average" 2>/dev/null)"
    break
  done
  case " $__dbx_seen " in *" $v "*) ;; *) if command -v lspci >/dev/null 2>&1 && [ -n "$addr" ] && ! __dbx_over; then echo "DRM_LSPCI $(bounded lspci -mm -s "$addr" 2>/dev/null | head -n 1)"; fi ;; esac
  echo DRM_GPU_END
done
"#
}

/// Parses every domestic section. CLI devices win per vendor; DRM sysfs cards
/// are merged for any vendor that no CLI covered (so mixed-vendor hosts do not
/// drop a card, while covered vendors are never double-counted).
pub(super) fn parse(output: &str, start_index: u64) -> Vec<GpuInfo> {
    let mut devices = Vec::new();
    devices.extend(parse_compact(
        marker_section(output, "MT_GPU_BEGIN", "MT_GPU_END"),
        "mthreads",
    ));
    devices.extend(parse_hygon(marker_section(
        output,
        "HY_GPU_BEGIN",
        "HY_GPU_END",
    )));
    devices.extend(parse_cambricon(marker_section(
        output,
        "CN_GPU_BEGIN",
        "CN_GPU_END",
    )));
    devices.extend(parse_metax(marker_section(
        output,
        "MX_GPU_BEGIN",
        "MX_GPU_END",
    )));
    devices.extend(parse_iluvatar(marker_section(
        output,
        "IX_GPU_BEGIN",
        "IX_GPU_END",
    )));
    devices.extend(parse_biren(marker_section(
        output,
        "BR_GPU_BEGIN",
        "BR_GPU_END",
    )));
    devices.extend(parse_enflame(marker_section(
        output,
        "EF_GPU_BEGIN",
        "EF_GPU_END",
    )));
    let cli_vendors: std::collections::HashSet<String> =
        devices.iter().map(|gpu| gpu.vendor.clone()).collect();
    for gpu in parse_drm(output) {
        if !cli_vendors.contains(&gpu.vendor) {
            devices.push(gpu);
        }
    }
    // Two parsers (or two tools of one vendor) can report the same UUID for
    // different cards: suffix later duplicates so Vue list keys and the
    // uuid-keyed process join never collapse two devices into one. The first
    // duplicate becomes `<uuid>#1`.
    let mut seen: std::collections::HashMap<String, usize> = std::collections::HashMap::new();
    for device in &mut devices {
        let count = seen.entry(device.uuid.clone()).or_insert(0);
        if *count > 0 {
            device.uuid = format!("{}#{}", device.uuid, count);
        }
        *count += 1;
    }
    for (offset, device) in devices.iter_mut().enumerate() {
        device.index = start_index + offset as u64;
    }
    devices
}

#[cfg(test)]
#[path = "domestic_tests.rs"]
mod tests;
