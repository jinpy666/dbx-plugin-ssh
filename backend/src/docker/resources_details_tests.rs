//! Pure parser/projection tests for `docker/resources/inspect`: tolerant
//! JSON extraction, whitelist projection (no Env/history/driver Options),
//! usedBy row parsing and argv shapes.

use serde_json::json;

use super::*;

#[test]
fn inspect_parser_tolerates_stderr_warnings_around_the_document() {
    let output = "WARNING: No swap limit support\n\
                  [{\"Id\":\"sha256:abc\",\"Name\":\"demo\"}]\n\
                  WARNING: trailing collector noise\n";
    let document = parse_inspect_document(output).unwrap();
    assert_eq!(document["Id"], "sha256:abc");
    assert_eq!(document["Name"], "demo");
}

#[test]
fn inspect_parser_takes_the_first_object_and_accepts_a_bare_object() {
    let first = parse_inspect_document("[{\"Id\":\"one\"},{\"Id\":\"two\"}]").unwrap();
    assert_eq!(first["Id"], "one");

    let bare = parse_inspect_document("{\"Id\":\"bare\"}").unwrap();
    assert_eq!(bare["Id"], "bare");
}

#[test]
fn inspect_parser_rejects_missing_empty_and_unexpected_shapes() {
    assert!(parse_inspect_document("")
        .unwrap_err()
        .contains("no JSON document"));
    assert!(parse_inspect_document("WARNING: only noise")
        .unwrap_err()
        .contains("no JSON document"));
    assert!(parse_inspect_document("[]")
        .unwrap_err()
        .contains("empty array"));
    assert!(parse_inspect_document("[1,2]")
        .unwrap_err()
        .contains("unexpected JSON shape"));
    assert!(parse_inspect_document("42")
        .unwrap_err()
        .contains("no JSON document"));
    assert!(parse_inspect_document("[{not json}]")
        .unwrap_err()
        .contains("Could not parse"));
}

#[test]
fn image_projection_keeps_safe_fields_and_drops_env_and_history() {
    let document = json!({
        "Id": "sha256:1a2b3c4d5e6f7081",
        "RepoTags": ["nginx:1.27", "nginx:latest"],
        "RepoDigests": ["repo@sha256:0123456789abcdef"],
        "Created": "2026-11-20T08:15:04Z",
        "Size": 142_000_000,
        "Architecture": "amd64",
        "Os": "linux",
        "Author": "NGINX Docker Maintainers",
        "Config": {
            "Env": ["SECRET_TOKEN=super-secret"],
            "Labels": { "maintainer": "nginx", "org.opencontainers.image.version": "1.27" }
        },
        "History": [{ "CreatedBy": "SECRET build command" }]
    });
    let details = image_details(&document);
    assert_eq!(details["id"], "sha256:1a2b3c4d5e6f7081");
    assert_eq!(details["repoTags"], json!(["nginx:1.27", "nginx:latest"]));
    assert_eq!(
        details["repoDigests"],
        json!(["repo@sha256:0123456789abcdef"])
    );
    assert_eq!(details["createdAt"], "2026-11-20T08:15:04Z");
    assert_eq!(details["size"], "142MB");
    assert_eq!(details["sizeBytes"], 142_000_000_u64);
    assert_eq!(details["architecture"], "amd64");
    assert_eq!(details["os"], "linux");
    assert_eq!(details["author"], "NGINX Docker Maintainers");
    assert_eq!(details["labels"]["maintainer"], "nginx");
    assert_eq!(
        details["labels"]["org.opencontainers.image.version"],
        "1.27"
    );

    let serialized = details.to_string();
    assert!(!serialized.contains("SECRET_TOKEN"), "{serialized}");
    assert!(!serialized.contains("super-secret"), "{serialized}");
    assert!(!serialized.contains("History"), "{serialized}");
    assert!(!serialized.contains("Env"), "{serialized}");
}

#[test]
fn volume_projection_drops_driver_options_and_keeps_created_at_when_present() {
    let document = json!({
        "Name": "pgdata",
        "Driver": "local",
        "Scope": "local",
        "Mountpoint": "/var/lib/docker/volumes/pgdata/_data",
        "CreatedAt": "2026-11-01T10:00:00Z",
        "Labels": { "team": "dbx" },
        "Options": { "password": "driver-secret" }
    });
    let details = volume_details(&document);
    assert_eq!(details["name"], "pgdata");
    assert_eq!(details["driver"], "local");
    assert_eq!(details["scope"], "local");
    assert_eq!(
        details["mountpoint"],
        "/var/lib/docker/volumes/pgdata/_data"
    );
    assert_eq!(details["labels"]["team"], "dbx");
    assert_eq!(details["createdAt"], "2026-11-01T10:00:00Z");
    let serialized = details.to_string();
    assert!(!serialized.contains("driver-secret"), "{serialized}");
    assert!(!serialized.contains("Options"), "{serialized}");

    let older = volume_details(&json!({ "Name": "legacy", "Driver": "local" }));
    assert_eq!(older["createdAt"], serde_json::Value::Null);
}

#[test]
fn network_projection_keeps_ipam_and_labels() {
    let document = json!({
        "Id": "0f1e2d3c4b5a",
        "Name": "app-net",
        "Driver": "bridge",
        "Scope": "local",
        "Internal": true,
        "Attachable": true,
        "Labels": { "com.docker.compose.project": "dbx" },
        "IPAM": {
            "Driver": "default",
            "Config": [
                { "Subnet": "172.18.0.0/16", "Gateway": "172.18.0.1" },
                { "Subnet": "fd00::/64", "Gateway": "fd00::1" }
            ]
        },
        "Options": { "com.docker.network.bridge.name": "dbx0" }
    });
    let details = network_details(&document);
    assert_eq!(details["id"], "0f1e2d3c4b5a");
    assert_eq!(details["name"], "app-net");
    assert_eq!(details["driver"], "bridge");
    assert_eq!(details["scope"], "local");
    assert_eq!(details["internal"], true);
    assert_eq!(details["attachable"], true);
    assert_eq!(details["labels"]["com.docker.compose.project"], "dbx");
    assert_eq!(details["ipam"].as_array().unwrap().len(), 2);
    assert_eq!(details["ipam"][0]["subnet"], "172.18.0.0/16");
    assert_eq!(details["ipam"][1]["gateway"], "fd00::1");
}

#[test]
fn network_used_by_reads_the_containers_map_and_skips_bad_keys() {
    let document = json!({
        "Containers": {
            "aaaaaaaaaaaa": { "Name": "web", "IPv4Address": "172.18.0.2/16" },
            "bbbbbbbbbbbb": { "Name": "db", "IPv4Address": "172.18.0.3/16" },
            "not-a-container-id": { "Name": "noise" }
        }
    });
    let rows = network_used_by(&document);
    assert_eq!(rows.len(), 2);
    assert_eq!(rows[0].name, "db");
    assert_eq!(rows[0].id, "bbbbbbbbbbbb");
    assert_eq!(rows[1].name, "web");
    assert_eq!(rows[0].state, "");

    assert!(network_used_by(&json!({})).is_empty());
}

#[test]
fn used_by_section_parses_tab_rows_and_ignores_malformed_lines() {
    let section = "aaaaaaaaaaaa\tweb\t running \r\n\
                   bbbbbbbbbbbb\tdb\texited\n\
                   short\tnoise\trunning\n\
                   zzzzzzzzzzzz\tbad hex\trunning\n\
                   cccccccccccc\talone\n\
                   \n\
                   dddddddddddd\tapi\tpaused\nextra-column\n";
    let rows = parse_used_by_section(section);
    assert_eq!(rows.len(), 3);
    assert_eq!(
        rows[0],
        UsedByRow {
            id: "aaaaaaaaaaaa".to_string(),
            name: "web".to_string(),
            state: "running".to_string(),
        }
    );
    assert_eq!(rows[1].name, "db");
    assert_eq!(rows[1].state, "exited");
    assert_eq!(rows[2].name, "api");
}

#[test]
fn inspect_and_used_by_argv_match_the_cli_contract() {
    assert_eq!(
        inspect_args(ResourceKind::Images, "sha256:abcdef123456"),
        vec!["image", "inspect", "sha256:abcdef123456"]
    );
    assert_eq!(
        inspect_args(ResourceKind::Volumes, "pgdata"),
        vec!["volume", "inspect", "pgdata"]
    );
    assert_eq!(
        inspect_args(ResourceKind::Networks, "0f1e2d3c4b5a"),
        vec!["network", "inspect", "0f1e2d3c4b5a"]
    );

    let image_args = used_by_args(ResourceKind::Images, "sha256:abcdef123456").unwrap();
    assert_eq!(
        image_args,
        vec![
            "ps",
            "-a",
            "--filter",
            "ancestor=sha256:abcdef123456",
            "--format",
            USED_BY_FORMAT,
        ]
    );
    assert_eq!(
        used_by_args(ResourceKind::Volumes, "pgdata").unwrap()[3],
        "volume=pgdata"
    );
    assert!(used_by_args(ResourceKind::Networks, "0f1e2d3c4b5a").is_none());
}

#[test]
fn human_bytes_use_decimal_units() {
    assert_eq!(format_human_bytes(0), "0B");
    assert_eq!(format_human_bytes(999), "999B");
    assert_eq!(format_human_bytes(1_000), "1.00kB");
    assert_eq!(format_human_bytes(142_000_000), "142MB");
    assert_eq!(format_human_bytes(41_200_000), "41.2MB");
    assert_eq!(format_human_bytes(1_500_000_000), "1.50GB");
}

#[test]
fn details_payload_carries_resource_id_details_and_used_by_rows() {
    let payload = details_payload(
        ResourceKind::Volumes,
        "pgdata",
        json!({ "name": "pgdata", "driver": "local" }),
        vec![UsedByRow {
            id: "aaaaaaaaaaaa".to_string(),
            name: "postgres".to_string(),
            state: "running".to_string(),
        }],
    );
    assert_eq!(payload["resource"], "volumes");
    assert_eq!(payload["id"], "pgdata");
    assert_eq!(payload["details"]["driver"], "local");
    assert_eq!(payload["usedBy"][0]["name"], "postgres");
    assert_eq!(payload["usedBy"][0]["state"], "running");
}
