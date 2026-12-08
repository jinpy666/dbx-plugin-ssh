//! 容器创建/重命名的纯校验、argv 渲染与审计脱敏单测（不连 SSH、不跑 CLI）。

use super::container_ops::*;
use super::EngineConfig;

fn base_request() -> CreateRequest {
    CreateRequest {
        name: "web".to_string(),
        image: "nginx:1.27".to_string(),
        command: vec!["sh".to_string(), "-c".to_string(), "echo hi".to_string()],
        environment: vec!["FOO=bar baz".to_string()],
        ports: vec![PortBinding {
            host_ip: "127.0.0.1".to_string(),
            host_port: Some(8080),
            container_port: 80,
            protocol: "tcp".to_string(),
        }],
        mounts: vec![MountBinding {
            mount_type: "volume".to_string(),
            source: "data".to_string(),
            target: "/data".to_string(),
            read_only: true,
        }],
        network: "app-net".to_string(),
        restart_policy: "unless-stopped".to_string(),
        start: true,
        user: String::new(),
        working_dir: String::new(),
        labels: Default::default(),
    }
}

#[test]
fn builds_run_argv_with_fixed_flags_and_positional_values() {
    let args = build_create_args(&base_request()).unwrap();
    assert_eq!(
        args,
        vec![
            "run",
            "-d",
            "--name",
            "web",
            "--restart",
            "unless-stopped",
            "--env",
            "FOO=bar baz",
            "--publish",
            "127.0.0.1:8080:80/tcp",
            "--mount",
            "type=volume,source=data,target=/data,readonly",
            "--network",
            "app-net",
            "nginx:1.27",
            "sh",
            "-c",
            "echo hi",
        ]
    );
}

#[test]
fn create_without_start_does_not_pass_detach() {
    let mut request = base_request();
    request.start = false;
    let args = build_create_args(&request).unwrap();
    assert_eq!(args[0], "create");
    assert!(!args.contains(&"-d".to_string()));
}

#[test]
fn rejects_unsafe_names_and_images() {
    let mut request = base_request();
    request.name = "web;rm -rf /".to_string();
    assert!(build_create_args(&request).is_err());

    let mut request = base_request();
    request.name = "-web".to_string();
    assert!(build_create_args(&request).is_err());

    let mut request = base_request();
    request.image = "nginx;rm".to_string();
    assert!(build_create_args(&request).is_err());

    let mut request = base_request();
    request.image = "-bad".to_string();
    assert!(build_create_args(&request).is_err());
}

#[test]
fn rejects_malformed_environment_entries() {
    let mut request = base_request();
    request.environment = vec!["NOEQUALS".to_string()];
    assert!(build_create_args(&request).is_err());

    let mut request = base_request();
    request.environment = vec!["1KEY=value".to_string()];
    assert!(build_create_args(&request).is_err());

    let mut request = base_request();
    request.environment = vec!["KEY=value".to_string()];
    assert!(build_create_args(&request).is_ok());
}

#[test]
fn renders_port_variants_and_rejects_bad_protocols() {
    let mut request = base_request();
    request.ports = vec![PortBinding {
        host_ip: String::new(),
        host_port: Some(8080),
        container_port: 80,
        protocol: "udp".to_string(),
    }];
    let args = build_create_args(&request).unwrap();
    assert!(args.contains(&"8080:80/udp".to_string()));

    let mut request = base_request();
    request.ports = vec![PortBinding {
        host_ip: "::1".to_string(),
        host_port: Some(8080),
        container_port: 80,
        protocol: String::new(),
    }];
    let args = build_create_args(&request).unwrap();
    assert!(args.contains(&"[::1]:8080:80/tcp".to_string()));

    let mut request = base_request();
    request.ports = vec![PortBinding {
        host_ip: String::new(),
        host_port: None,
        container_port: 0,
        protocol: "tcp".to_string(),
    }];
    assert!(build_create_args(&request).is_err());

    let mut request = base_request();
    request.ports = vec![PortBinding {
        host_ip: String::new(),
        host_port: None,
        container_port: 80,
        protocol: "sctp".to_string(),
    }];
    assert!(build_create_args(&request).is_err());

    let mut request = base_request();
    request.ports = vec![PortBinding {
        host_ip: "127.0.0.1".to_string(),
        host_port: None,
        container_port: 80,
        protocol: "tcp".to_string(),
    }];
    assert!(build_create_args(&request).is_err());
}

#[test]
fn renders_mounts_and_rejects_unsafe_paths() {
    let mut request = base_request();
    request.mounts = vec![MountBinding {
        mount_type: "bind".to_string(),
        source: "/srv/app".to_string(),
        target: "/app/".to_string(),
        read_only: false,
    }];
    let args = build_create_args(&request).unwrap();
    assert!(args.contains(&"type=bind,source=/srv/app,target=/app".to_string()));

    let mut request = base_request();
    request.mounts = vec![MountBinding {
        mount_type: "bind".to_string(),
        source: "relative/path".to_string(),
        target: "/app".to_string(),
        read_only: false,
    }];
    assert!(build_create_args(&request).is_err());

    let mut request = base_request();
    request.mounts = vec![MountBinding {
        mount_type: "volume".to_string(),
        source: "data".to_string(),
        target: "/../etc".to_string(),
        read_only: false,
    }];
    assert!(build_create_args(&request).is_err());

    let mut request = base_request();
    request.mounts = vec![MountBinding {
        mount_type: "tmpfs".to_string(),
        source: "/tmp".to_string(),
        target: "/data".to_string(),
        read_only: false,
    }];
    assert!(build_create_args(&request).is_err());
}

#[test]
fn restart_policy_accepts_base_modes_and_retry_suffix() {
    assert_eq!(normalize_restart_policy("").unwrap(), "no");
    assert_eq!(normalize_restart_policy("always").unwrap(), "always");
    assert_eq!(
        normalize_restart_policy("on-failure:3").unwrap(),
        "on-failure:3"
    );
    assert!(normalize_restart_policy("on-failure:1001").is_err());
    assert!(normalize_restart_policy("sometimes").is_err());
}

#[test]
fn audit_text_redacts_environment_and_command_values() {
    let engine = EngineConfig {
        cli: "docker".to_string(),
        endpoint: None,
    };
    let mut request = base_request();
    request.environment = vec!["TOKEN=super-secret".to_string()];
    request.command = vec!["run".to_string(), "--password=secret".to_string()];
    let audit = create_audit_text(&engine, &request);
    assert!(audit.contains("docker run nginx:1.27"));
    assert!(audit.contains("name=web"));
    assert!(!audit.contains("super-secret"));
    assert!(!audit.contains("--password"));
}

#[test]
fn remote_command_quotes_every_argument() {
    let engine = EngineConfig {
        cli: "docker".to_string(),
        endpoint: Some("unix:///run/docker.sock".to_string()),
    };
    let args = vec![
        "create".to_string(),
        "--name".to_string(),
        "it's".to_string(),
    ];
    let command = remote_command(&engine, &args);
    assert!(command.starts_with("export DOCKER_HOST="));
    assert!(command.contains("'create' '--name' 'it'\\''s'"));
}

#[test]
fn container_id_parse_skips_warning_lines() {
    let output = "WARNING: image platform mismatch\n\n4f2a1b3c4d5e6f708192a3b4c5d6e7f8091a2b3c4d5e6f708192a3b4c5d6e7f8\n";
    assert_eq!(
        parse_container_id(output).unwrap(),
        "4f2a1b3c4d5e6f708192a3b4c5d6e7f8091a2b3c4d5e6f708192a3b4c5d6e7f8"
    );
    assert!(parse_container_id("no id here").is_none());
}

#[test]
fn name_validation_bounds() {
    assert!(validate_container_name("web-1").is_ok());
    assert!(validate_container_name("").is_err());
    assert!(validate_container_name(&"a".repeat(129)).is_err());
    assert!(validate_container_name("web/1").is_err());
}
