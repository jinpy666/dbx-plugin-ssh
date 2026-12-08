//! 资源清单 / 引擎概览的纯解析与安全门单测（不连 SSH、不跑 CLI）。

use serde_json::json;

use super::resources::*;
use super::resources_engine::*;
use super::scripts::{parse_action, DockerAction};
use super::EngineConfig;

#[test]
fn human_bytes_accepts_decimal_and_iec_units() {
    assert_eq!(parse_human_bytes("0B"), 0);
    assert_eq!(parse_human_bytes("512B"), 512);
    assert_eq!(parse_human_bytes("1.5kB"), 1_500);
    assert_eq!(parse_human_bytes("142MB"), 142_000_000);
    assert_eq!(parse_human_bytes("2.25GB"), 2_250_000_000);
    assert_eq!(parse_human_bytes("1.5GiB"), 1_610_612_736);
    assert_eq!(parse_human_bytes("--"), 0);
    assert_eq!(parse_human_bytes("N/A"), 0);
    assert_eq!(parse_human_bytes("garbage"), 0);
}

#[test]
fn images_group_tags_by_id_and_skip_none() {
    let section = concat!(
        "sha256:aaaa\tnginx\t1.27\tsha256:1111\t2026-01-02 03:04:05 +0000 UTC\t142MB\n",
        "sha256:aaaa\tnginx\tlatest\t<none>\t2026-01-02 03:04:05 +0000 UTC\t142MB\n",
        "sha256:bbbb\t<none>\t<none>\t<none>\t2026-01-03 00:00:00 +0000 UTC\t10MB\n",
    );
    let rows = parse_images_section(section);
    assert_eq!(rows.len(), 2);
    assert_eq!(rows[0].id, "sha256:aaaa");
    assert_eq!(rows[0].repo_tags, vec!["nginx:1.27", "nginx:latest"]);
    assert_eq!(rows[0].size_bytes, 142_000_000);
    assert_eq!(rows[0].repo_digests, vec!["sha256:1111"]);
    assert!(rows[1].repo_tags.is_empty());
}

#[test]
fn images_legacy_rows_have_no_digest() {
    let section = "sha256:cccc\tredis\t7\t2026-01-01 00:00:00 +0000 UTC\t40MB\n";
    let rows = parse_images_section(section);
    assert_eq!(rows.len(), 1);
    assert!(rows[0].repo_digests.is_empty());
    assert_eq!(rows[0].size, "40MB");
}

#[test]
fn resources_payload_reports_available_and_merges_legacy() {
    let output = concat!(
        "DBXDOCKER_PROBE\n",
        "docker-found\n",
        "daemon-ok\n",
        "DBXDOCKER_IMAGES\n",
        "DBXDOCKER_IMAGES_LEGACY\n",
        "sha256:dddd\talpine\t3.20\t2026-01-01 00:00:00 +0000 UTC\t8MB\n",
    );
    let payload = resources_payload(output, ResourceKind::Images);
    assert_eq!(payload["available"], true);
    assert_eq!(payload["needsSudo"], false);
    assert_eq!(payload["resource"], "images");
    assert_eq!(payload["items"][0]["repoTags"][0], "alpine:3.20");
}

#[test]
fn marker_text_inside_a_resource_name_does_not_switch_to_legacy() {
    let output = concat!(
        "DBXDOCKER_PROBE\n",
        "docker-found\n",
        "daemon-ok\n",
        "DBXDOCKER_VOLUMES\n",
        "DBXDOCKER_VOLUMES_LEGACY\tlocal\tlocal\t/var/lib/docker/volumes/x/_data\n",
    );
    let payload = resources_payload(output, ResourceKind::Volumes);
    assert_eq!(payload["items"][0]["name"], "DBXDOCKER_VOLUMES_LEGACY");
}

#[test]
fn resources_payload_marks_found_but_denied() {
    let output = "DBXDOCKER_PROBE\ndocker-found\ndaemon-denied\nDBXDOCKER_VOLUMES\n";
    let payload = resources_payload(output, ResourceKind::Volumes);
    assert_eq!(payload["available"], false);
    assert_eq!(payload["needsSudo"], true);
    assert_eq!(payload["items"], json!([]));
}

#[test]
fn volumes_parse_modern_and_legacy_shapes() {
    let modern = "data\tlocal\tlocal\t/var/lib/docker/volumes/data/_data\n";
    let rows = parse_volumes_section(modern);
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0].name, "data");
    assert_eq!(rows[0].mountpoint, "/var/lib/docker/volumes/data/_data");

    let legacy = "cache\tlocal\tlocal\n";
    let rows = parse_volumes_section(legacy);
    assert_eq!(rows[0].name, "cache");
    assert_eq!(rows[0].mountpoint, "");
}

#[test]
fn networks_parse_modern_and_legacy_shapes() {
    let modern = "0f1e2d3c4b5a\tbridge\tbridge\tlocal\ttrue\n";
    let rows = parse_networks_section(modern);
    assert_eq!(rows.len(), 1);
    assert!(rows[0].internal);
    assert_eq!(rows[0].name, "bridge");

    let legacy = "0f1e2d3c4b5a\thost\thost\tlocal\n";
    let rows = parse_networks_section(legacy);
    assert_eq!(rows[0].driver, "host");
    assert!(!rows[0].internal);
}

#[test]
fn system_df_parses_spaced_type_and_percent() {
    let section = concat!(
        "TYPE            TOTAL     ACTIVE    SIZE      RECLAIMABLE\n",
        "Images          5         2         1.2GB     500MB (41%)\n",
        "Containers      3         1         100MB     100MB (100%)\n",
        "Local Volumes   2         1         200MB     0B (0%)\n",
        "Build Cache     10        0         1GB       1GB\n",
    );
    let rows = parse_system_df(section);
    assert_eq!(rows.len(), 4);
    assert_eq!(rows[0].kind, "images");
    assert_eq!(rows[0].total, 5);
    assert_eq!(rows[0].size_bytes, 1_200_000_000);
    assert_eq!(rows[0].reclaimable_bytes, 500_000_000);
    assert_eq!(rows[0].reclaimable_percent, Some(41));
    assert_eq!(rows[2].kind, "volumes");
    assert_eq!(rows[3].kind, "buildCache");
    assert_eq!(rows[3].reclaimable_percent, None);
}

#[test]
fn engine_payload_summarises_version_info_and_disk_usage() {
    let version = json!({
        "Client": { "Version": "27.0.0" },
        "Server": { "Version": "27.0.1", "ApiVersion": "1.46" }
    })
    .to_string();
    let info = json!({
        "OperatingSystem": "Ubuntu 24.04",
        "Architecture": "x86_64",
        "KernelVersion": "6.8.0",
        "Driver": "overlay2",
        "Containers": 4,
        "ContainersRunning": 2,
        "ContainersPaused": 1,
        "ContainersStopped": 1,
        "Images": 9,
        "DockerRootDir": "/var/lib/docker",
        "SecurityOptions": ["name=seccomp,profile=builtin"],
        "Warnings": ["storage driver warning"]
    })
    .to_string();
    let output = format!(
        "DBXDOCKER_PROBE\ndocker-found\ndaemon-ok\nDBXDOCKER_VERSION\n{version}\nDBXDOCKER_INFO\n{info}\nDBXDOCKER_DF\nTYPE TOTAL ACTIVE SIZE RECLAIMABLE\nImages 9 2 1GB 200MB (20%)\n"
    );
    let payload = engine_payload(&output);
    assert_eq!(payload["available"], true);
    assert_eq!(payload["summary"]["engineVersion"], "27.0.1");
    assert_eq!(payload["summary"]["apiVersion"], "1.46");
    assert_eq!(payload["summary"]["containersRunning"], 2);
    assert_eq!(payload["summary"]["images"], 9);
    assert_eq!(
        payload["summary"]["securityOptions"][0],
        "name=seccomp,profile=builtin"
    );
    assert_eq!(payload["diskUsage"][0]["kind"], "images");
    assert_eq!(payload["diskUsage"][0]["reclaimablePercent"], 20);
}

#[test]
fn engine_payload_degrades_when_json_is_missing() {
    let output = "DBXDOCKER_PROBE\ndocker-found\ndaemon-ok\nDBXDOCKER_VERSION\n\nDBXDOCKER_INFO\n\nDBXDOCKER_DF\n";
    let payload = engine_payload(output);
    assert_eq!(payload["available"], true);
    assert_eq!(payload["version"], json!(null));
    assert_eq!(payload["summary"]["engineVersion"], "");
    assert_eq!(payload["diskUsage"], json!([]));
}

#[test]
fn resource_id_gates_reject_metacharacters() {
    assert!(validate_image_id("sha256:0123456789ab").is_ok());
    assert!(validate_image_id("0123456789ab").is_ok());
    assert!(validate_image_id("0123456789AB").is_err());
    assert!(validate_image_id("--force").is_err());
    assert!(validate_image_id("sha256:xyz").is_err());

    assert!(validate_volume_name("data_1.2-3").is_ok());
    assert!(validate_volume_name("_data").is_err());
    assert!(validate_volume_name("data;rm -rf /").is_err());
    assert!(validate_volume_name("").is_err());

    assert!(validate_network_id("0123456789ab").is_ok());
    assert!(validate_network_id("bridge").is_err());
    assert!(validate_network_id("0123456789AB").is_err());
}

#[test]
fn remove_command_keeps_endpoint_in_exec_text_only() {
    let engine = EngineConfig {
        cli: "docker".to_string(),
        endpoint: Some("unix:///run/docker.sock".to_string()),
    };
    let audit = remove_audit_command(&engine, ResourceKind::Volumes, "data");
    assert_eq!(audit, "docker volume rm data");
    let exec = remove_exec_command(&engine, ResourceKind::Volumes, "data");
    assert!(exec.starts_with("export DOCKER_HOST="));
    assert!(exec.ends_with("docker volume rm data"));
}

#[test]
fn unavailable_payload_keeps_resource_identity() {
    let payload = ResourceKind::Networks.unavailable_payload(true);
    assert_eq!(payload["available"], false);
    assert_eq!(payload["needsSudo"], true);
    assert_eq!(payload["resource"], "networks");
}

#[test]
fn scripts_carry_markers_and_no_user_input() {
    let engine = EngineConfig::default();
    let images = resources_script(&engine, ResourceKind::Images);
    assert!(images.starts_with("sh -s <<'DBXDOCKER'"));
    assert!(images.contains("DBXDOCKER_IMAGES"));
    assert!(images.contains("images --no-trunc --format"));
    let engine_script = engine_script(&engine);
    assert!(engine_script.contains("DBXDOCKER_VERSION"));
    assert!(engine_script.contains("DBXDOCKER_DF"));
}

#[test]
fn action_whitelist_includes_pause_and_unpause() {
    assert_eq!(parse_action("pause").unwrap(), DockerAction::Pause);
    assert_eq!(parse_action("unpause").unwrap(), DockerAction::Unpause);
    assert_eq!(parse_action("resume").unwrap(), DockerAction::Unpause);
    assert!(parse_action("exec").is_err());
}
