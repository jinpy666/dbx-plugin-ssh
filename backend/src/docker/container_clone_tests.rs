//! 容器复制：inspect 解析、名称派生、受控 create 请求与审计脱敏单测。

use serde_json::json;

use super::container_clone::*;
use super::container_ops::build_create_args;

fn inspect_fixture() -> String {
    json!([{
        "Name": "/web-1",
        "Image": "sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
        "Config": {
            "Image": "nginx:1.27",
            "Cmd": ["nginx", "-g", "daemon off;"],
            "Env": ["FOO=bar", "PATH=/usr/bin", "NOEQUALS"],
            "User": "nginx:nginx",
            "WorkingDir": "/usr/share/nginx/html",
            "Labels": {
                "com.docker.compose.project": "app",
                "com.docker.compose.service": "web",
                "ops.owner": "team-a"
            }
        },
        "HostConfig": {
            "RestartPolicy": { "Name": "on-failure", "MaximumRetryCount": 3 }
        },
        "Mounts": [{ "Type": "volume", "Name": "data", "Destination": "/data" }],
        "NetworkSettings": { "Networks": { "app-net": {} } }
    }])
    .to_string()
}

#[test]
fn parses_only_the_controlled_clone_subset() {
    let config = parse_inspect(&inspect_fixture()).unwrap();
    assert_eq!(config.source_name, "web-1");
    assert_eq!(
        config.image,
        "sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
    );
    assert_eq!(config.command, vec!["nginx", "-g", "daemon off;"]);
    assert_eq!(config.environment, vec!["FOO=bar", "PATH=/usr/bin"]);
    assert_eq!(config.user, "nginx:nginx");
    assert_eq!(config.working_dir, "/usr/share/nginx/html");
    assert_eq!(config.restart_policy, "on-failure:3");
    assert_eq!(
        config.labels,
        [("ops.owner".to_string(), "team-a".to_string())]
            .into_iter()
            .collect()
    );
}

#[test]
fn build_clone_request_excludes_ports_mounts_and_network() {
    let config = parse_inspect(&inspect_fixture()).unwrap();
    let request = build_clone_request(&config, "web-1-copy");
    assert!(request.ports.is_empty());
    assert!(request.mounts.is_empty());
    assert!(request.network.is_empty());
    assert!(!request.start);
    let args = build_create_args(&request).unwrap();
    assert_eq!(args[0], "create");
    assert!(!args.contains(&"--publish".to_string()));
    assert!(!args.contains(&"--mount".to_string()));
    assert!(!args.contains(&"--network".to_string()));
    assert!(args.contains(&"--user".to_string()));
    assert!(args.contains(&"--workdir".to_string()));
    assert!(args.contains(&"--label".to_string()));
}

#[test]
fn derives_and_validates_names() {
    assert_eq!(derive_clone_name("web-1"), "web-1-copy");
    assert_eq!(derive_clone_name(""), "container-copy");
    let long = "a".repeat(200);
    assert!(derive_clone_name(&long).len() <= 128);
    assert_eq!(resolve_clone_name("custom", "web-1").unwrap(), "custom");
    assert_eq!(resolve_clone_name("", "web-1").unwrap(), "web-1-copy");
    assert!(resolve_clone_name("bad/name", "web-1").is_err());
}

#[test]
fn inspect_tolerates_surrounding_warnings() {
    let output = format!(
        "WARNING: fixture warning\n{}\ntrailing warning",
        inspect_fixture()
    );
    let config = parse_inspect(&output).unwrap();
    assert_eq!(config.source_name, "web-1");
}

#[test]
fn inspect_errors_are_readable() {
    assert!(parse_inspect("not json").is_err());
    assert!(parse_inspect("[]").is_err());
    assert!(parse_inspect("{}").is_err());
    assert!(parse_inspect(r#"[{"Name":"/x","Config":{}}]"#).is_err());
}

#[test]
fn audit_text_never_leaks_environment_or_command() {
    let config = parse_inspect(&inspect_fixture()).unwrap();
    let request = build_clone_request(&config, "web-1-copy");
    let engine = super::EngineConfig::default();
    let audit = clone_audit_text(&engine, &request, "0123456789ab");
    assert!(audit.contains("name=web-1-copy"));
    assert!(audit.contains("clone-of=0123456789ab"));
    assert!(!audit.contains("FOO=bar"));
    assert!(!audit.contains("daemon off"));
}
