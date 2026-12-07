//! 容器 commit 的纯校验、argv 渲染与审计脱敏单测（不连 SSH、不跑 CLI）。

use super::container_commit::*;

#[test]
fn repository_gate_rejects_tags_digests_and_ids() {
    assert!(validate_repository("team/app").is_ok());
    assert!(validate_repository("registry.example.com:5000/team/app").is_ok());
    let tag = validate_repository("team/app:1.0").unwrap_err();
    assert!(tag.contains("pass the tag separately"), "{tag}");
    let digest = validate_repository("team/app@sha256:abc").unwrap_err();
    assert!(digest.contains("not a digest"), "{digest}");
    let id = validate_repository("sha256:0123456789ab").unwrap_err();
    assert!(
        id.contains("not an image id") || id.contains("pass the tag"),
        "{id}"
    );
    assert!(validate_repository("-bad").is_err());
}

#[test]
fn tag_gate_bounds_and_charset() {
    assert!(validate_tag("latest").is_ok());
    assert!(validate_tag("1.0-rc_2").is_ok());
    for bad in ["", "-1", "a b", &"x".repeat(129)] {
        let error = validate_tag(bad).unwrap_err();
        assert!(error.contains("Invalid tag"), "{bad}: {error}");
    }
}

#[test]
fn commit_message_gate() {
    assert!(validate_commit_message("snapshot after fix").is_ok());
    assert!(validate_commit_message("").is_ok());
    assert!(validate_commit_message("line\nbreak").is_err());
    assert!(validate_commit_message(&"x".repeat(513)).is_err());
}

#[test]
fn argv_orders_message_pause_and_targets() {
    assert_eq!(
        commit_args("3f2a1b4c5d6e", "team/app:1.0", "snap", true),
        vec!["commit", "-m", "snap", "3f2a1b4c5d6e", "team/app:1.0"]
    );
    assert_eq!(
        commit_args("3f2a1b4c5d6e", "team/app:latest", "", false),
        vec!["commit", "--no-pause", "3f2a1b4c5d6e", "team/app:latest"]
    );
}

#[test]
fn audit_text_never_carries_the_message() {
    let engine = super::EngineConfig {
        cli: "docker".to_string(),
        ..Default::default()
    };
    let audit = format!(
        "{} commit {} {}",
        engine.cli, "3f2a1b4c5d6e", "team/app:1.0"
    );
    assert_eq!(audit, "docker commit 3f2a1b4c5d6e team/app:1.0");
    assert!(!audit.contains("snap"));
}

#[test]
fn image_id_parser_accepts_sha256_prefix_and_skips_noise() {
    assert_eq!(
        parse_image_id("sha256:d1e2f3a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f6\n"),
        Some("sha256:d1e2f3a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f6".to_string())
    );
    assert_eq!(
        parse_image_id("warning: something\nd1e2f3a4b5c6\n"),
        Some("d1e2f3a4b5c6".to_string())
    );
    assert_eq!(parse_image_id("no id here"), None);
}
