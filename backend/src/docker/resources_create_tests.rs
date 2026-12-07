//! 卷/网络创建的纯校验、argv 渲染与审计脱敏单测（不连 SSH、不跑 CLI）。

use super::resources::ResourceKind;
use super::resources_create::*;

#[test]
fn only_volumes_and_networks_are_creatable() {
    assert_eq!(creatable_kind("volumes").unwrap(), ResourceKind::Volumes);
    assert_eq!(creatable_kind("networks").unwrap(), ResourceKind::Networks);
    let error = creatable_kind("images").unwrap_err();
    assert!(
        error.contains("Unsupported docker resource create 'images'"),
        "{error}"
    );
    assert!(error.contains("docker/images/pull"), "{error}");
    let unknown = creatable_kind("secrets").unwrap_err();
    assert!(unknown.contains("Unsupported docker resource"), "{unknown}");
}

#[test]
fn volume_argv_keeps_fixed_flags_and_trailing_name() {
    assert_eq!(
        build_create_args(ResourceKind::Volumes, "dbx-data", "", false, &[]).unwrap(),
        vec!["volume", "create", "dbx-data"]
    );
    assert_eq!(
        build_create_args(ResourceKind::Volumes, "dbx-data", "local", false, &[]).unwrap(),
        vec!["volume", "create", "--driver", "local", "dbx-data"]
    );
}

#[test]
fn network_argv_adds_internal_and_labels() {
    let labels = vec!["team=dbx".to_string(), "env=smoke".to_string()];
    assert_eq!(
        build_create_args(ResourceKind::Networks, "dbx-net", "bridge", true, &labels).unwrap(),
        vec![
            "network",
            "create",
            "--driver",
            "bridge",
            "--internal",
            "--label",
            "team=dbx",
            "--label",
            "env=smoke",
            "dbx-net"
        ]
    );
}

#[test]
fn internal_flag_is_rejected_for_volumes() {
    let error = build_create_args(ResourceKind::Volumes, "dbx-data", "", true, &[]).unwrap_err();
    assert!(
        error.contains("internal is only supported for networks"),
        "{error}"
    );
}

#[test]
fn names_drivers_and_labels_are_gated() {
    let bad_name = build_create_args(ResourceKind::Networks, "-dbx", "", false, &[]).unwrap_err();
    assert!(bad_name.contains("Invalid network name"), "{bad_name}");
    let bad_volume =
        build_create_args(ResourceKind::Volumes, "bad/name", "", false, &[]).unwrap_err();
    assert!(bad_volume.contains("Invalid volume name"), "{bad_volume}");
    let bad_driver =
        build_create_args(ResourceKind::Volumes, "ok", "bad driver", false, &[]).unwrap_err();
    assert!(bad_driver.contains("Invalid driver"), "{bad_driver}");
    for label in ["novalue", "=value", "bad key=v"] {
        let error = build_create_args(ResourceKind::Volumes, "ok", "", false, &[label.to_string()])
            .unwrap_err();
        assert!(error.contains("Invalid label"), "{label}: {error}");
    }
    let long = format!("k={}", "x".repeat(300));
    let error = build_create_args(ResourceKind::Volumes, "ok", "", false, &[long]).unwrap_err();
    assert!(error.contains("too long"), "{error}");
}

#[test]
fn label_count_is_capped() {
    let labels: Vec<String> = (0..17).map(|index| format!("k{index}=v")).collect();
    let error = build_create_args(ResourceKind::Volumes, "ok", "", false, &labels).unwrap_err();
    assert!(error.contains("Too many labels (max 16)"), "{error}");
}

#[test]
fn audit_text_never_carries_label_values() {
    let engine = super::EngineConfig {
        cli: "docker".to_string(),
        ..Default::default()
    };
    let audit = create_audit_text(&engine, ResourceKind::Volumes, "dbx-data");
    assert_eq!(audit, "docker volume create dbx-data");
    let network = create_audit_text(&engine, ResourceKind::Networks, "dbx-net");
    assert_eq!(network, "docker network create dbx-net");
    assert!(!audit.contains('='));
}

#[test]
fn image_creation_is_refused_by_the_argv_builder_too() {
    let error = build_create_args(ResourceKind::Images, "whatever", "", false, &[]).unwrap_err();
    assert!(
        error.contains("Unsupported docker resource create"),
        "{error}"
    );
}
