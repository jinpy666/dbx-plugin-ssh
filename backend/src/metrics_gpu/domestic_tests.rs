use super::*;

const MIB_U64: u64 = 1024 * 1024;

// —— collector script ————————————————————————————————

#[test]
fn probe_script_covers_every_vendor_behind_an_availability_check() {
    let script = crate::metrics::metrics_gpu::gpu_overview_script();
    for command in [
        "mthreads-gmi",
        "hy-smi",
        "cnmon",
        "mx-smi",
        "ixsmi",
        "brsmi",
        "efsmi",
    ] {
        assert!(script.contains(command), "missing {command}: {script}");
    }
    // Absolute install paths used when the tool is not on PATH.
    for path in [
        "/opt/hyhal/bin/hy-smi",
        "/usr/local/bin/cnmon",
        "/opt/mxdriver/bin/mx-smi",
        "/opt/maca/bin/mx-smi",
        "/usr/local/corex/bin/ixsmi",
    ] {
        assert!(script.contains(path), "missing {path}: {script}");
    }
    for marker in [
        "MT_GPU_BEGIN",
        "HY_GPU_BEGIN",
        "CN_GPU_BEGIN",
        "MX_GPU_BEGIN",
        "IX_GPU_BEGIN",
        "BR_GPU_BEGIN",
        "EF_GPU_BEGIN",
        "DRM_GPU_BEGIN",
    ] {
        assert!(script.contains(marker), "missing {marker}: {script}");
    }
    // Every SMI call (including nvidia-smi) goes through bounded + 6s soft deadline.
    assert!(script.contains("bounded()"), "{script}");
    assert!(script.contains("bounded nvidia-smi"), "{script}");
    assert!(script.contains("timeout -k 1 2"), "{script}");
    assert!(script.contains("timeout 2"), "{script}");
    assert!(script.contains("kill -9"), "{script}");
    assert!(script.contains("__dbx_over()"), "{script}");
    assert!(script.contains("__dbx_seen"), "{script}");
    // DRM fallback reads only the known sysfs files.
    for file in [
        "gpu_busy_percent",
        "mem_info_vram_used",
        "mem_info_vram_total",
    ] {
        assert!(script.contains(file), "missing {file}: {script}");
    }
    assert!(script.contains("temp1_input"), "{script}");
    assert!(script.contains("power1_average"), "{script}");
}

// —— Moore Threads / Biren compact tables ————————————

const MTHREADS_FIXTURE: &str = "\
MT_GPU_BEGIN
mthreads-gmi:2.0.0           Driver Version:3.0.0
ID   Name           |PCIe                |%GPU  Mem
     Device Type    |Pcie Lane Width     |Temp  MPC Capable
0    MTT S2000      |00000000:03:00.0    |0%    4MiB(16384MiB)
     Physical       |8x(8x)              |51C   NO
1    MTT S80        |00000000:04:00.0    |37%   2048MiB(8192MiB)
     Physical       |16x(16x)            |62C   NO
Processes:
ID   PID       Process name                         GPU Memory Usage
1    4242      python worker.py                     2048MiB
MT_GPU_END
";

#[test]
fn parses_mthreads_two_line_rows_without_a_power_column() {
    let devices = parse_compact(MTHREADS_FIXTURE, "mthreads");
    assert_eq!(devices.len(), 2);
    let first = &devices[0];
    assert_eq!(first.vendor, "mthreads");
    assert_eq!(first.name, "MTT S2000");
    assert_eq!(first.uuid, "mthreads:00000000:03:00.0");
    assert_eq!(first.driver.as_deref(), Some("3.0.0"));
    assert_eq!(first.utilization, Some(0.0));
    assert_eq!(first.temperature, Some(51.0));
    assert_eq!(first.used_mem, Some(4 * MIB_U64));
    assert_eq!(first.total_mem, Some(16_384 * MIB_U64));
    assert_eq!(first.free_mem, Some(16_380 * MIB_U64));
    // The default table has no power/fan/pstate columns.
    assert_eq!(first.power_draw, None);
    assert_eq!(first.power_limit, None);
    assert_eq!(first.fan, None);
    assert_eq!(first.pstate, None);
    // Process rows after `Processes:` are not mistaken for devices.
    assert!(first.processes.is_empty());

    let second = &devices[1];
    assert_eq!(second.name, "MTT S80");
    assert_eq!(second.utilization, Some(37.0));
    assert_eq!(second.temperature, Some(62.0));
    assert_eq!(second.used_mem, Some(2048 * MIB_U64));
}

#[test]
fn mthreads_output_without_the_driver_line_or_rows_degrades_to_empty() {
    assert!(parse_compact("MT_GPU_BEGIN\nmthreads-gmi:2.0.0\nMT_GPU_END\n", "mthreads").is_empty());
    let devices = parse_compact(
        "MT_GPU_BEGIN\n0  MTT S80  |00000000:03:00.0\nMT_GPU_END\n",
        "mthreads",
    );
    // A row without the memory column is skipped instead of panicking.
    assert!(devices.is_empty());
}

// —— DCU hy-smi ————————————————————————————————————————

const HYGON_JSON_FIXTURE: &str = "\
HY_GPU_BEGIN
{\"card0\":{\"Card series\":\"K100_AI\",\"Unique ID\":\"0x1234\",\"DCU use (%)\":\"37\",\"vram Total Memory (MiB)\":65536,\"vram Total Used Memory (MiB)\":2048,\"Temperature (Sensor edge) (C)\":\"51.0\",\"Average Graphics Package Power (W)\":\"75.0\",\"Driver version\":\"6.3.16\"},\
\"card1\":{\"Card series\":\"K100\",\"DCU use (%)\":\"N/A\",\"vram Total Memory (MiB)\":\"16384\",\"vram Total Used Memory (MiB)\":\"0\",\"Temperature (Sensor junction) (C)\":\"60\"}}
HY_GPU_END
";

#[test]
fn parses_hygon_json_with_units_in_key_names_and_missing_fields() {
    let devices = parse_hygon(marker_section(
        HYGON_JSON_FIXTURE,
        "HY_GPU_BEGIN",
        "HY_GPU_END",
    ));
    assert_eq!(devices.len(), 2);
    let first = &devices[0];
    assert_eq!(first.vendor, "hygon");
    assert_eq!(first.name, "K100_AI");
    assert_eq!(first.uuid, "0x1234");
    assert_eq!(first.driver.as_deref(), Some("6.3.16"));
    assert_eq!(first.utilization, Some(37.0));
    assert_eq!(first.temperature, Some(51.0));
    assert_eq!(first.power_draw, Some(75.0));
    assert_eq!(first.total_mem, Some(65_536 * MIB_U64));
    assert_eq!(first.used_mem, Some(2048 * MIB_U64));
    assert_eq!(first.free_mem, Some(63_488 * MIB_U64));

    let second = &devices[1];
    // N/A utilization becomes null; junction temperature is the fallback.
    assert_eq!(second.utilization, None);
    assert_eq!(second.temperature, Some(60.0));
    assert_eq!(second.power_draw, None);
    assert_eq!(second.driver, None);
    assert_eq!(second.uuid, "hygon:1");
    assert_eq!(second.used_mem, Some(0));
}

const HYGON_TABLE_FIXTURE: &str = "\
HY_GPU_BEGIN
======================= Hygon System Management Interface =======================
================================= Concise Info =================================
DCU  Temp   AvgPwr  Fan  Perf  PwrCap  VRAM%  DCU%  Mode
0    51.0C  75.0W   12%  auto  300.0W  18%    96%   Normal
1    45.0C  N/A     0%   auto  300.0W  0%     0%    Normal
HY_GPU_END
";

#[test]
fn parses_hygon_concise_table_and_optional_columns_by_header_name() {
    let devices = parse_hygon(marker_section(
        HYGON_TABLE_FIXTURE,
        "HY_GPU_BEGIN",
        "HY_GPU_END",
    ));
    assert_eq!(devices.len(), 2);
    assert_eq!(devices[0].temperature, Some(51.0));
    assert_eq!(devices[0].power_draw, Some(75.0));
    assert_eq!(devices[0].power_limit, Some(300.0));
    assert_eq!(devices[0].fan, Some(12.0));
    assert_eq!(devices[0].mem_util, Some(18.0));
    assert_eq!(devices[0].utilization, Some(96.0));
    // VRAM% alone carries no byte totals, so no progress bar is drawn.
    assert_eq!(devices[0].total_mem, None);
    assert_eq!(devices[1].power_draw, None);
}

// —— Cambricon cnmon ——————————————————————————————————

const CAMBRICON_FIXTURE: &str = "\
CN_GPU_BEGIN
Card 0
    Product Name                 : MLU370-X4
    UUID                         : 1234-5678
    Driver                       : v5.10.22
    Health State
        Device                   : Good
    Utilization
        MLU Average              : 66 %
    Temperature
        Board                    : 45 C
        Chip                     : 50 C
    Physical Memory Usage
        Total                    : 23308 MiB
        Used                     : 1024 MiB
        Free                     : 22284 MiB
    Power
        Usage                    : 44 W
        Cap                      : 150 W
Card 1
    Product Name                 : MLU270
    UUID                         : 8765-4321
    Driver                       : v4.20.18
    Health State
        Device                   : Good
    Utilization
        MLU Average              : 0 %
    Temperature
        Board                    : 38 C
    Physical Memory Usage
        Total                    : 16384 MiB
        Used                     : 0 MiB
CN_GPU_END
";

#[test]
fn parses_cambricon_card_blocks_with_sectioned_keys() {
    let devices = parse_cambricon(CAMBRICON_FIXTURE);
    assert_eq!(devices.len(), 2);
    let first = &devices[0];
    assert_eq!(first.vendor, "cambricon");
    assert_eq!(first.name, "MLU370-X4");
    assert_eq!(first.uuid, "1234-5678");
    assert_eq!(first.driver.as_deref(), Some("v5.10.22"));
    assert_eq!(first.utilization, Some(66.0));
    assert_eq!(first.temperature, Some(50.0)); // Chip wins over Board
    assert_eq!(first.total_mem, Some(23_308 * MIB_U64));
    assert_eq!(first.used_mem, Some(1024 * MIB_U64));
    assert_eq!(first.free_mem, Some(22_284 * MIB_U64));
    assert_eq!(first.power_draw, Some(44.0));
    assert_eq!(first.power_limit, Some(150.0));

    let second = &devices[1];
    assert_eq!(second.name, "MLU270");
    assert_eq!(second.temperature, Some(38.0));
    assert_eq!(second.power_draw, None);
    assert_eq!(second.free_mem, Some(16_384 * MIB_U64));
}

#[test]
fn cambricon_empty_or_header_only_output_yields_nothing() {
    assert!(parse_cambricon("").is_empty());
    assert!(parse_cambricon("Card 0\n").is_empty());
    assert!(parse_cambricon("Card 0\n  UUID : N/A\n").is_empty());
}

// —— MetaX mx-smi ——————————————————————————————————————

const METAX_FIXTURE: &str = "\
MX_GPU_BEGIN
+-----------------------------------------------------------------------------+
| MetaX-SMI                     Driver Version: 2.1.0        CUDA Version: N/A |
|-------------------------------+----------------------+----------------------|
|   0  MetaX C500          On   | 0000:0e:00.0  Off    | 0%   Disabled         |
| 57W / 350W    35C   P0        | 826 / 65536 MiB      | Available             |
|   1  MetaX C280          On   | 0000:0f:00.0  Off    | 12%  Disabled         |
| 70W / 300W    48C   P0        | 4096 / 32768 MiB     | Available             |
+-----------------------------------------------------------------------------+
MX_GPU_END
";

#[test]
fn parses_metax_two_line_rows_with_power_and_memory() {
    let devices = parse_metax(METAX_FIXTURE);
    assert_eq!(devices.len(), 2);
    let first = &devices[0];
    assert_eq!(first.vendor, "metax");
    assert_eq!(first.name, "MetaX C500");
    assert_eq!(first.uuid, "metax:0000:0e:00.0");
    assert_eq!(first.utilization, Some(0.0));
    assert_eq!(first.temperature, Some(35.0));
    assert_eq!(first.power_draw, Some(57.0));
    assert_eq!(first.power_limit, Some(350.0));
    assert_eq!(first.used_mem, Some(826 * MIB_U64));
    assert_eq!(first.total_mem, Some(65_536 * MIB_U64));

    let second = &devices[1];
    assert_eq!(second.name, "MetaX C280");
    assert_eq!(second.utilization, Some(12.0));
    assert_eq!(second.temperature, Some(48.0));
    assert_eq!(second.used_mem, Some(4096 * MIB_U64));
}

#[test]
fn metax_missing_memory_row_does_not_emit_a_device() {
    assert!(parse_metax(
        "MX_GPU_BEGIN\n|   0  MetaX C500          On   | 0000:0e:00.0  Off    | 0%   Disabled         |\nMX_GPU_END\n"
    )
    .is_empty());
}

// —— Iluvatar ixsmi XML ————————————————————————————————

const ILUVATAR_FIXTURE: &str = "\
IX_GPU_BEGIN
<?xml version=\"1.0\" encoding=\"UTF-8\"?>
<nvidia_smi_log>
<gpu id=\"0000:3b:00.0\">
  <product_name>BI-V100</product_name>
  <uuid>GPU-1111</uuid>
  <minor_number>0</minor_number>
  <driver_version>4.2.0</driver_version>
  <fb_memory_usage>
    <total>32768 MiB</total>
    <used>1024 MiB</used>
  </fb_memory_usage>
  <utilization>
    <gpu_util>37 %</gpu_util>
  </utilization>
  <temperature>
    <gpu_temp>45 C</gpu_temp>
  </temperature>
  <power_readings>
    <power_draw>70.00 W</power_draw>
    <power_limit>300.00 W</power_limit>
  </power_readings>
</gpu>
<gpu id=\"0000:3c:00.0\">
  <product_name>BI-V150</product_name>
  <uuid>GPU-2222</uuid>
  <minor_number>1</minor_number>
  <fb_memory_usage>
    <total>16384 MiB</total>
    <used>0 MiB</used>
  </fb_memory_usage>
  <utilization><gpu_util>0 %</gpu_util></utilization>
  <temperature><gpu_temp>N/A</gpu_temp></temperature>
</gpu>
</nvidia_smi_log>
IX_GPU_END
";

#[test]
fn parses_iluvatar_xml_blocks_and_missing_power_readings() {
    let devices = parse_iluvatar(marker_section(
        ILUVATAR_FIXTURE,
        "IX_GPU_BEGIN",
        "IX_GPU_END",
    ));
    assert_eq!(devices.len(), 2);
    let first = &devices[0];
    assert_eq!(first.vendor, "iluvatar");
    assert_eq!(first.name, "BI-V100");
    assert_eq!(first.uuid, "GPU-1111");
    assert_eq!(first.driver.as_deref(), Some("4.2.0"));
    assert_eq!(first.utilization, Some(37.0));
    assert_eq!(first.temperature, Some(45.0));
    assert_eq!(first.total_mem, Some(32_768 * MIB_U64));
    assert_eq!(first.used_mem, Some(1024 * MIB_U64));
    assert_eq!(first.free_mem, Some(31_744 * MIB_U64));
    assert_eq!(first.power_draw, Some(70.0));
    assert_eq!(first.power_limit, Some(300.0));

    let second = &devices[1];
    assert_eq!(second.name, "BI-V150");
    assert_eq!(second.temperature, None);
    assert_eq!(second.power_draw, None);
    assert_eq!(second.used_mem, Some(0));
}

#[test]
fn iluvatar_truncated_xml_still_returns_the_complete_gpu() {
    let devices = parse_iluvatar(
        "IX_GPU_BEGIN\n<gpu id=\"0000:01:00.0\"><product_name>BI-V100</product_name></gpu>\n",
    );
    assert_eq!(devices.len(), 1);
    assert_eq!(devices[0].uuid, "iluvatar:0");
}

// —— Biren brsmi ———————————————————————————————————————

#[test]
fn parses_biren_query_csv_and_falls_back_to_the_table_layout() {
    let csv = "\
BR_GPU_BEGIN
0, BR100, GPU-biren-0, 0000:01:00.0, 15, 1024, 16384, 45
1, BR104, , 0000:02:00.0, N/A, 0, 32768, N/A
BR_GPU_END
";
    let devices = parse_biren(csv);
    assert_eq!(devices.len(), 2);
    assert_eq!(devices[0].vendor, "biren");
    assert_eq!(devices[0].name, "BR100");
    assert_eq!(devices[0].uuid, "GPU-biren-0");
    assert_eq!(devices[0].utilization, Some(15.0));
    assert_eq!(devices[0].used_mem, Some(1024 * MIB_U64));
    assert_eq!(devices[0].total_mem, Some(16_384 * MIB_U64));
    assert_eq!(devices[0].temperature, Some(45.0));
    // Empty uuid falls back to the bus id; N/A counters stay null.
    assert_eq!(devices[1].uuid, "biren:0000:02:00.0");
    assert_eq!(devices[1].utilization, None);
    assert_eq!(devices[1].temperature, None);

    let table = parse_biren(
        "BR_GPU_BEGIN\n0  BR100  |0000:01:00.0 | 0%  123MiB(16384MiB)\n     Physical |16x(16x) |45C N/A\nBR_GPU_END\n",
    );
    assert_eq!(table.len(), 1);
    assert_eq!(table[0].used_mem, Some(123 * MIB_U64));
    assert_eq!(table[0].temperature, Some(45.0));
}

// —— Enflame efsmi ————————————————————————————————————

const ENFLAME_FIXTURE: &str = "\
EF_GPU_BEGIN
DEV ID 0
    Dev Name          : Enflame S60
    Dev UUID          : EF-0001
    Dev SN            : SN123
    GCU Usage         : 0%
    Used Size         : 512 MiB
    Total Size        : 16384 MiB
    GCU Temp          : 45 C
    Cur Power         : 70 W
    Power Capa        : 300 W
    Domain            : 0000
    Bus               : 01
    Dev               : 00
    Func              : 0
DEV ID 1
    Dev Name          : Enflame S60
    GCU Usage         : 100%
    Mem Usage         : 16384 MiB
    Mem Size          : 16384 MiB
    GCU Temp          : 80 C
EF_GPU_END
";

#[test]
fn parses_enflame_dev_blocks_with_alternate_memory_keys() {
    let devices = parse_enflame(ENFLAME_FIXTURE);
    assert_eq!(devices.len(), 2);
    let first = &devices[0];
    assert_eq!(first.vendor, "enflame");
    assert_eq!(first.name, "Enflame S60");
    assert_eq!(first.uuid, "EF-0001");
    assert_eq!(first.utilization, Some(0.0));
    assert_eq!(first.used_mem, Some(512 * MIB_U64));
    assert_eq!(first.total_mem, Some(16_384 * MIB_U64));
    assert_eq!(first.free_mem, Some(15_872 * MIB_U64));
    assert_eq!(first.temperature, Some(45.0));
    assert_eq!(first.power_draw, Some(70.0));
    assert_eq!(first.power_limit, Some(300.0));

    let second = &devices[1];
    assert_eq!(second.uuid, "enflame:1");
    assert_eq!(second.utilization, Some(100.0));
    assert_eq!(second.used_mem, Some(16_384 * MIB_U64));
    assert_eq!(second.power_draw, None);
}

// —— DRM sysfs fallback ————————————————————————————————

const DRM_FIXTURE: &str = "\
GPU_AVAILABLE 1
DRM_GPU_BEGIN
DRM_VENDOR 0x1ed5
DRM_ADDR 0000:03:00.0
DRM_BUSY 17
DRM_VRAM_USED 1073741824
DRM_VRAM_TOTAL 4294967296
DRM_TEMP 51000
DRM_POWER 75000000
DRM_LSPCI 03:00.0 \"VGA compatible controller\" \"VendorX\" \"MTT S80\" -r01 \"VendorX\" \"MTT S80\"
DRM_GPU_END
DRM_GPU_BEGIN
DRM_VENDOR 0x1e52
DRM_ADDR 0000:04:00.0
DRM_GPU_END
DRM_GPU_BEGIN
DRM_VENDOR 0x0731
DRM_ADDR 0000:05:00.0
DRM_VRAM_TOTAL 4294967296
DRM_GPU_END
";

#[test]
fn drm_fallback_uses_verified_vendor_ids_and_converts_sysfs_units() {
    let devices = parse_drm(DRM_FIXTURE);
    // 0x1e52 is Tenstorrent and must not be reported as a domestic GPU.
    assert_eq!(devices.len(), 2);
    let first = &devices[0];
    assert_eq!(first.vendor, "mthreads");
    assert_eq!(first.name, "MTT S80");
    assert_eq!(first.uuid, "drm:0000:03:00.0");
    assert_eq!(first.utilization, Some(17.0));
    assert_eq!(first.used_mem, Some(1024 * MIB_U64));
    assert_eq!(first.total_mem, Some(4 * 1024 * MIB_U64));
    assert_eq!(first.temperature, Some(51.0)); // millidegrees
    assert_eq!(first.power_draw, Some(75.0)); // microwatts

    let second = &devices[1];
    assert_eq!(second.vendor, "jingjia");
    assert_eq!(second.total_mem, Some(4 * 1024 * MIB_U64));
    assert_eq!(second.used_mem, None);
}

#[test]
fn empty_or_unknown_vendor_output_degrades_cleanly() {
    assert!(parse("", 0).is_empty());
    let unknown = "DRM_GPU_BEGIN\nDRM_VENDOR 0x10de\nDRM_ADDR 0000:01:00.0\nDRM_GPU_END\n";
    assert!(parse(unknown, 0).is_empty());
}

#[test]
fn duplicate_uuid_across_parsers_gets_a_suffix_on_later_cards() {
    // CoreX XML and Biren CSV both report `GPU-dup` for different cards; the
    // second one must not share the first one's list key / process join key.
    let output = "IX_GPU_BEGIN\n<gpu id=\"0000:01:00.0\"><product_name>BI-V100</product_name><uuid>GPU-dup</uuid></gpu>\nIX_GPU_END\n\
                  BR_GPU_BEGIN\n0, BR100, GPU-dup, 0000:02:00.0, 15, 1024, 16384, 45\n1, BR104, GPU-dup, 0000:03:00.0, 20, 2048, 16384, 50\nBR_GPU_END\n";
    let devices = parse(output, 0);
    assert_eq!(devices.len(), 3);
    assert_eq!(devices[0].vendor, "iluvatar");
    assert_eq!(devices[0].uuid, "GPU-dup");
    assert_eq!(devices[1].uuid, "GPU-dup#1");
    assert_eq!(devices[2].uuid, "GPU-dup#2");
    assert_eq!(devices[1].vendor, "biren");
    // Indices still run in list order after the rename.
    assert_eq!(devices[2].index, 2);
}

#[test]
fn cli_devices_take_precedence_per_vendor_and_merge_uncovered_drm_vendors() {
    // MTHREADS_FIXTURE covers mthreads (2 cards); DRM_FIXTURE has 1 mthreads + 1 jingjia.
    // The mthreads DRM row is deduped, while uncovered jingjia merges cleanly.
    let output = format!("{MTHREADS_FIXTURE}\n{DRM_FIXTURE}");
    let devices = parse(&output, 3);
    assert_eq!(devices.len(), 3);
    assert_eq!(devices[0].vendor, "mthreads");
    assert_eq!(devices[1].vendor, "mthreads");
    assert_eq!(devices[2].vendor, "jingjia");
    // Indices are offset past the NVIDIA rows.
    assert_eq!(devices[0].index, 3);
    assert_eq!(devices[1].index, 4);
    assert_eq!(devices[2].index, 5);
}

#[test]
fn parses_newer_hygon_json_keys_and_wrapped_card_objects() {
    let fixture = "HY_GPU_BEGIN\n{\"system\":{\"driver version\":\"6.4\"},\"card_0\":{\"Product Name\":\"K100-AI\",\"HCU Utilization (%)\":\"42\",\"Total VRAM (MiB)\":65536,\"Used VRAM (MiB)\":4096,\"Temperature (C)\":\"55\",\"Power Cap (W)\":\"300\"}}\nHY_GPU_END\n";
    let devices = parse_hygon(marker_section(fixture, "HY_GPU_BEGIN", "HY_GPU_END"));
    assert_eq!(devices.len(), 1);
    assert_eq!(devices[0].name, "K100-AI");
    assert_eq!(devices[0].utilization, Some(42.0));
    assert_eq!(devices[0].temperature, Some(55.0));
    assert_eq!(devices[0].used_mem, Some(4096 * MIB_U64));
    assert_eq!(devices[0].total_mem, Some(65_536 * MIB_U64));
    assert_eq!(devices[0].power_limit, Some(300.0));

    // Top-level array (some DTK wrappers emit an array of cards).
    let array = "HY_GPU_BEGIN\n[{\"Product Name\":\"K100\",\"CU Utilization (%)\":\"7\",\"Total VRAM (MiB)\":\"16384\",\"Used VRAM (MiB)\":\"1024\"}]\nHY_GPU_END\n";
    let devices = parse_hygon(marker_section(array, "HY_GPU_BEGIN", "HY_GPU_END"));
    assert_eq!(devices.len(), 1);
    assert_eq!(devices[0].utilization, Some(7.0));
}

#[test]
fn parses_biren_three_line_default_table() {
    let fixture = "BR_GPU_BEGIN\n+---------------------------------------------+\n| 0   Biren106B | 00000000:90:00.0 |  0 |\n| 30  P0  35W / 300W | 0MiB / 32512MiB | 0%  Default |\n| Persistence-M | Off |\n+---------------------------------------------+\nBR_GPU_END\n";
    let devices = parse_biren(marker_section(fixture, "BR_GPU_BEGIN", "BR_GPU_END"));
    assert_eq!(devices.len(), 1);
    assert_eq!(devices[0].name, "Biren106B");
    assert_eq!(devices[0].uuid, "biren:00000000:90:00.0");
    assert_eq!(devices[0].utilization, Some(0.0));
    assert_eq!(devices[0].temperature, Some(30.0));
    assert_eq!(devices[0].power_draw, Some(35.0));
    assert_eq!(devices[0].power_limit, Some(300.0));
    assert_eq!(devices[0].used_mem, Some(0));
    assert_eq!(devices[0].total_mem, Some(32_512 * MIB_U64));
}

#[test]
fn iluvatar_xml_reads_the_performance_state() {
    let fixture = "IX_GPU_BEGIN\n<gpu id=\"0000:01:00.0\"><product_name>BI-V100</product_name><performance_state>P0</performance_state></gpu>\nIX_GPU_END\n";
    let devices = parse_iluvatar(marker_section(fixture, "IX_GPU_BEGIN", "IX_GPU_END"));
    assert_eq!(devices[0].pstate.as_deref(), Some("P0"));
}

#[test]
fn unit_lexing_rejects_mhz_mw_and_percent_and_handles_degree_and_mw_power() {
    // MHz and mW must never be misread as MiB/GiB memory columns.
    assert_eq!(units::memory_pair("1500MHz 750mW"), None);
    assert_eq!(units::memory_pair("96% 23308 MiB"), None);
    // Single-unit `used / total GiB` applies the total's unit to used as well.
    assert_eq!(
        units::memory_pair("2 / 16 GiB"),
        Some((2 * 1024 * MIB_U64, 16 * 1024 * MIB_U64))
    );
    // Degree sign variants in temperatures and mW/uW power scaling.
    assert_eq!(units::token_number("51°C", 'C'), Some(51.0));
    assert_eq!(units::token_number("58℃", 'C'), Some(58.0));
    assert_eq!(units::parse_power_watts("70000 mW"), Some(70.0));
    assert_eq!(units::parse_power_watts("75000000 uW"), Some(75.0));
    assert_eq!(units::parse_power_watts("125.5 W"), Some(125.5));
}

#[test]
fn na_uuids_fall_back_to_unique_device_keys_and_empty_hygon_json_falls_back_to_table() {
    // Two Biren CSV rows reporting N/A UUID and N/A bus must get distinct uuids.
    let biren = "0, BR100, N/A, N/A, 12, N/A, 32768, 45\n1, BR100, N/A, N/A, 34, 1024, 32768, 48\n";
    let cards = parse_biren(biren);
    assert_eq!(cards.len(), 2);
    assert_ne!(cards[0].uuid, cards[1].uuid);
    assert_eq!(cards[0].uuid, "biren:0");
    assert_eq!(cards[1].uuid, "biren:1");
    assert_eq!(cards[0].used_mem, None);
    assert_eq!(cards[0].total_mem, Some(32_768 * MIB_U64));

    // Hygon JSON with N/A Unique ID on two cards + null card ignored.
    let hygon_na = r#"{"card0":{"Card series":"K100","Unique ID":"N/A"},"card1":{"Card series":"K100","Unique ID":"N/A"},"card2":null}"#;
    let cards = parse_hygon(hygon_na);
    assert_eq!(cards.len(), 2);
    assert_ne!(cards[0].uuid, cards[1].uuid);

    // Metadata-only JSON (0 cards) yields empty instead of blocking fallback, and
    // HSMI / MetaX tables with MB/GB units still parse.
    assert!(parse_hygon(r#"{"system":{"driver":"6.4"}}"#).is_empty());
    let hsmi_mb = "| 0  K100-AI | 45°C 120W | 512MB / 16GB |\n| | | 25% |\n";
    let cards = parse_hygon(hsmi_mb);
    assert_eq!(cards.len(), 1);
    assert_eq!(cards[0].temperature, Some(45.0));
    assert_eq!(cards[0].used_mem, Some(512 * MIB_U64));
    assert_eq!(cards[0].total_mem, Some(16 * 1024 * MIB_U64));

    let mx_gb = "| 0 MetaX C500 On | 0000:0e:00.0 Off | 15% |\n| 50°C 120W / 300W | 2GB / 64GB |\n";
    let cards = parse_metax(mx_gb);
    assert_eq!(cards.len(), 1);
    assert_eq!(cards[0].temperature, Some(50.0));
    assert_eq!(cards[0].used_mem, Some(2 * 1024 * MIB_U64));
    assert_eq!(cards[0].total_mem, Some(64 * 1024 * MIB_U64));
}
