//! Docker 清理（prune）的纯解析与门禁单测：不连 SSH、不跑 CLI。

use serde_json::json;

use super::prune::*;

fn payload_for(_target: PruneTarget, listing: &str, df: &str) -> String {
    format!(
        "DBXDOCKER_PROBE\ndocker-found\ndaemon-ok\nDBXDOCKER_PRUNE\n{listing}\nDBXDOCKER_DF\n{df}"
    )
}

const DF_SAMPLE: &str = "TYPE            TOTAL     ACTIVE    SIZE      RECLAIMABLE
Images          10        9         20GB      1.2GB (6%)
Containers      3         1         120MB     90MB (75%)
Local Volumes   5         2         2GB       1GB (50%)
Build Cache     20        0         5GB       5GB
";

#[test]
fn parses_every_prune_target_and_rejects_unknown() {
    for (raw, expected) in [
        ("containers", PruneTarget::Containers),
        ("images", PruneTarget::Images),
        ("volumes", PruneTarget::Volumes),
        ("networks", PruneTarget::Networks),
        ("buildCache", PruneTarget::BuildCache),
        ("build-cache", PruneTarget::BuildCache),
    ] {
        assert_eq!(PruneTarget::parse(raw).unwrap(), expected, "{raw}");
    }
    let error = PruneTarget::parse("everything").unwrap_err();
    assert!(
        error.contains("Unsupported prune target 'everything'"),
        "{error}"
    );
    assert!(
        error.contains("containers, images, volumes, networks, buildCache"),
        "{error}"
    );
}

#[test]
fn prune_verbs_and_argv_stay_fixed() {
    assert_eq!(
        PruneTarget::Images.prune_args(),
        vec!["image", "prune", "-f"]
    );
    assert_eq!(
        PruneTarget::Containers.prune_args(),
        vec!["container", "prune", "-f"]
    );
    assert_eq!(
        PruneTarget::BuildCache.prune_args(),
        vec!["builder", "prune", "-f"]
    );
    assert_eq!(PruneTarget::Volumes.verb(), "volume prune");
    assert_eq!(PruneTarget::Networks.verb(), "network prune");
}

#[test]
fn preview_body_carries_markers_and_no_request_data() {
    let engine = super::EngineConfig {
        cli: "docker".to_string(),
        ..Default::default()
    };
    let body = preview_body(&engine, PruneTarget::Volumes);
    assert!(body.contains("DBXDOCKER_PROBE"), "{body}");
    assert!(body.contains("DBXDOCKER_PRUNE"), "{body}");
    assert!(body.contains("DBXDOCKER_DF"), "{body}");
    assert!(body.contains("'dangling=true'"), "{body}");
    assert!(!body.contains("${"), "{body}");
}

#[test]
fn preview_payload_parses_stopped_containers() {
    let listing = "3f2a1b4c5d6e\tweb-old\tnginx:1.27\tExited (0) 2 days ago\n\
                   9a8b7c6d5e4f\tworker\tbusybox:1.36\tCreated\n";
    let payload = preview_payload(
        &payload_for(PruneTarget::Containers, listing, DF_SAMPLE),
        PruneTarget::Containers,
    );
    assert_eq!(payload["available"], true);
    assert_eq!(payload["target"], "containers");
    assert_eq!(payload["count"], 2);
    assert_eq!(payload["items"][0]["id"], "3f2a1b4c5d6e");
    assert_eq!(payload["items"][0]["label"], "web-old");
    assert!(payload["items"][0]["detail"]
        .as_str()
        .unwrap()
        .contains("nginx:1.27"));
    assert_eq!(payload["reclaimable"], "90MB");
    assert_eq!(payload["reclaimableBytes"], 90_000_000);
}

#[test]
fn preview_payload_parses_dangling_images() {
    let listing = "sha256:0123456789ab\t<none>\t<none>\t1.2GB\n\
                   sha256:abcdef012345\tregistry.example.com/team/app\told\t300MB\n";
    let payload = preview_payload(
        &payload_for(PruneTarget::Images, listing, DF_SAMPLE),
        PruneTarget::Images,
    );
    assert_eq!(payload["count"], 2);
    assert_eq!(payload["items"][0]["label"], "<none>");
    assert_eq!(
        payload["items"][1]["label"],
        "registry.example.com/team/app:old"
    );
    assert_eq!(payload["reclaimable"], "1.2GB");
}

#[test]
fn preview_payload_parses_volumes_and_networks() {
    let volumes = preview_payload(
        &payload_for(PruneTarget::Volumes, "dbx-orphan\tlocal\n", DF_SAMPLE),
        PruneTarget::Volumes,
    );
    assert_eq!(volumes["items"][0]["label"], "dbx-orphan");
    assert_eq!(volumes["items"][0]["detail"], "local");
    assert_eq!(volumes["reclaimable"], "1GB");

    let networks = preview_payload(
        &payload_for(
            PruneTarget::Networks,
            "0f1e2d3c4b5a\tdbx-unused\tbridge\n",
            DF_SAMPLE,
        ),
        PruneTarget::Networks,
    );
    assert_eq!(networks["items"][0]["label"], "dbx-unused");
    // `system df` 没有 networks 行时按 0 处理。
    assert_eq!(networks["reclaimable"], "0B");
    assert_eq!(networks["reclaimableBytes"], 0);
}

#[test]
fn build_cache_lists_nothing_but_reports_reclaimable() {
    let payload = preview_payload(
        &payload_for(PruneTarget::BuildCache, "", DF_SAMPLE),
        PruneTarget::BuildCache,
    );
    assert_eq!(payload["count"], 0);
    assert_eq!(payload["items"].as_array().unwrap().len(), 0);
    assert_eq!(payload["reclaimable"], "5GB");
}

#[test]
fn cli_missing_degrades_to_unavailable_shape() {
    let output = "DBXDOCKER_PROBE\ndocker-missing\ndaemon-denied\n";
    let payload = preview_payload(output, PruneTarget::Volumes);
    assert_eq!(payload["available"], false);
    assert_eq!(payload["needsSudo"], false);
    assert_eq!(payload["target"], "volumes");
    assert_eq!(payload["count"], 0);

    let denied = preview_payload(
        "DBXDOCKER_PROBE\ndocker-found\ndaemon-denied\n",
        PruneTarget::Volumes,
    );
    assert_eq!(denied["available"], false);
    assert_eq!(denied["needsSudo"], true);
}

#[test]
fn reclaimed_size_is_read_from_prune_output() {
    assert_eq!(
        parse_reclaimed("Deleted Volumes:\ndbx-orphan\n\nTotal reclaimed space: 1.25GB\n"),
        "1.25GB"
    );
    assert_eq!(parse_reclaimed("Total reclaimed space: 0B"), "0B");
    assert_eq!(parse_reclaimed("nothing here"), "");
}

#[test]
fn expected_count_gate_accepts_absent_and_rejects_invalid() {
    assert_eq!(expected_count(&json!({})).unwrap(), None);
    assert_eq!(
        expected_count(&json!({ "expectedCount": 0 })).unwrap(),
        Some(0)
    );
    assert_eq!(
        expected_count(&json!({ "expectedCount": 7 })).unwrap(),
        Some(7)
    );
    let error = expected_count(&json!({ "expectedCount": -1 })).unwrap_err();
    assert!(error.contains("Invalid expectedCount"), "{error}");
    let error = expected_count(&json!({ "expectedCount": "3" })).unwrap_err();
    assert!(error.contains("Invalid expectedCount"), "{error}");
}
