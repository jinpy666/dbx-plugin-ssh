//! Compose 清单的纯解析单测（不连 SSH、不跑 CLI）。

use serde_json::json;

use super::compose::*;

fn payload(version: &str, listing: &str) -> String {
    format!(
        "DBXDOCKER_PROBE\ndocker-found\ndaemon-ok\nDBXDOCKER_COMPOSE_VERSION\n{version}\nDBXDOCKER_COMPOSE\n{listing}"
    )
}

#[test]
fn parses_status_words_and_counts() {
    assert_eq!(parse_status("running(3)"), ("running".to_string(), 3, 3));
    assert_eq!(parse_status("exited(2)"), ("exited".to_string(), 0, 2));
    assert_eq!(parse_status("unknown"), ("unknown".to_string(), 0, 0));
    assert_eq!(
        parse_status("  RUNNING(1)  "),
        ("running".to_string(), 1, 1)
    );
}

#[test]
fn parses_projects_with_string_config_files() {
    let listing =
        r#"[{"Name":"dbx","Status":"running(2)","ConfigFiles":"/srv/dbx/docker-compose.yml"}]"#;
    let output = compose_payload(&payload("2.29.7", listing));
    assert_eq!(output["available"], true);
    assert_eq!(output["composeVersion"], "2.29.7");
    assert_eq!(output["projects"][0]["name"], "dbx");
    assert_eq!(output["projects"][0]["running"], 2);
    assert_eq!(output["projects"][0]["total"], 2);
    assert_eq!(
        output["projects"][0]["configFiles"],
        json!(["/srv/dbx/docker-compose.yml"])
    );
}

#[test]
fn parses_projects_with_array_config_files_and_skips_nameless_rows() {
    let listing = r#"[{"Name":"a","Status":"exited(1)","ConfigFiles":["/a.yml","/b.yml"]},{"Status":"running(1)"}]"#;
    let output = compose_payload(&payload("2.30.0", listing));
    let projects = output["projects"].as_array().unwrap();
    assert_eq!(projects.len(), 1);
    assert_eq!(projects[0]["configFiles"], json!(["/a.yml", "/b.yml"]));
    assert_eq!(projects[0]["running"], 0);
}

#[test]
fn missing_compose_plugin_degrades_without_error() {
    let output = "DBXDOCKER_PROBE\ndocker-found\ndaemon-ok\nDBXDOCKER_COMPOSE_VERSION\n\nDBXDOCKER_COMPOSE\n";
    let payload = compose_payload(output);
    assert_eq!(payload["available"], false);
    assert_eq!(payload["composeVersion"], "");
    assert_eq!(payload["projects"], json!([]));
}

#[test]
fn daemon_denied_reports_needs_sudo() {
    let output = "DBXDOCKER_PROBE\ndocker-found\ndaemon-denied\nDBXDOCKER_COMPOSE_VERSION\n\n";
    let payload = compose_payload(output);
    assert_eq!(payload["available"], false);
    assert_eq!(payload["needsSudo"], true);

    let missing = compose_payload("DBXDOCKER_PROBE\ndocker-missing\ndaemon-denied\n");
    assert_eq!(missing["available"], false);
    assert_eq!(missing["needsSudo"], false);
}

#[test]
fn malformed_json_yields_no_projects_but_keeps_availability() {
    let output = compose_payload(&payload("2.29.7", "not json"));
    assert_eq!(output["available"], true);
    assert_eq!(output["projects"], json!([]));
}

#[test]
fn unavailable_payload_keeps_the_shape() {
    let payload = compose_unavailable_payload(true);
    assert_eq!(payload["available"], false);
    assert_eq!(payload["needsSudo"], true);
    assert_eq!(payload["projects"], json!([]));
}

#[test]
fn compose_body_carries_both_markers() {
    let engine = super::EngineConfig {
        cli: "docker".to_string(),
        ..Default::default()
    };
    let body = compose_body(&engine);
    assert!(body.contains(COMPOSE_VERSION_MARKER), "{body}");
    assert!(body.contains(COMPOSE_MARKER), "{body}");
    assert!(body.contains("compose ls --all --format json"), "{body}");
}

#[test]
fn action_whitelist_and_argv_are_fixed() {
    for (raw, expected) in [
        ("stop", ComposeAction::Stop),
        ("restart", ComposeAction::Restart),
        ("down", ComposeAction::Down),
    ] {
        assert_eq!(ComposeAction::parse(raw).unwrap(), expected);
    }
    let error = ComposeAction::parse("up").unwrap_err();
    assert!(error.contains("Unsupported compose action 'up'"), "{error}");
    assert!(error.contains("stop, restart, down"), "{error}");
    assert_eq!(
        action_args("dbx", ComposeAction::Down),
        vec!["compose", "-p", "dbx", "down"]
    );
    assert_eq!(
        action_args("dbx", ComposeAction::Restart),
        vec!["compose", "-p", "dbx", "restart"]
    );
}

#[test]
fn project_names_are_gated() {
    assert!(validate_project_name("dbx").is_ok());
    assert!(validate_project_name("dbx_web-1.2").is_ok());
    for bad in ["", "-dbx", "dbx;rm", "a b", &"x".repeat(64)] {
        let error = validate_project_name(bad).unwrap_err();
        assert!(
            error.contains("Invalid compose project name"),
            "{bad}: {error}"
        );
    }
}

#[test]
fn compose_file_gate_requires_absolute_yaml() {
    assert!(validate_config_file("/srv/dbx/docker-compose.yml").is_ok());
    assert!(validate_config_file("/srv/dbx/compose.YAML").is_ok());
    for (path, needle) in [
        ("rel/compose.yml", "expected an absolute path"),
        ("/srv/../compose.yml", "not allowed"),
        ("/srv/compose.json", "expected a .yml or .yaml file"),
        ("   ", "expected an absolute path"),
    ] {
        let error = validate_config_file(path).unwrap_err();
        assert!(error.contains(needle), "{path}: {error}");
    }
}

#[test]
fn up_argv_orders_project_file_and_build() {
    assert_eq!(
        up_args("dbx", "/srv/dbx/docker-compose.yml", false),
        vec![
            "compose",
            "-p",
            "dbx",
            "-f",
            "/srv/dbx/docker-compose.yml",
            "up",
            "-d"
        ]
    );
    assert_eq!(
        up_args("", "/srv/compose.yaml", true),
        vec!["compose", "-f", "/srv/compose.yaml", "up", "-d", "--build"]
    );
}
