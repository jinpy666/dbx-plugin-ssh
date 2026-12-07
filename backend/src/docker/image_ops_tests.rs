//! 镜像拉取/打标签/删标签/层历史的参数渲染与解析单测（不连 SSH、不跑 CLI）。

use super::image_ops::*;

#[test]
fn pull_tag_and_untag_args_are_positional() {
    assert_eq!(
        pull_args("nginx:1.27"),
        vec!["pull", "--quiet", "nginx:1.27"]
    );
    assert_eq!(
        tag_args(
            "sha256:0123456789ab",
            "registry.example.com/team/nginx:1.27"
        ),
        vec![
            "tag",
            "sha256:0123456789ab",
            "registry.example.com/team/nginx:1.27"
        ]
    );
    assert_eq!(untag_args("nginx:1.27"), vec!["rmi", "nginx:1.27"]);
    assert_eq!(
        history_args("nginx:1.27")[0..4].to_vec(),
        vec![
            "history".to_string(),
            "--no-trunc".to_string(),
            "--format".to_string(),
            HISTORY_FORMAT.to_string()
        ]
    );
}

#[test]
fn tag_target_rejects_digests_and_ids() {
    assert!(validate_tag_target("registry.example.com/team/nginx:1.27").is_ok());
    assert!(validate_tag_target("nginx").is_ok());
    assert!(validate_tag_target("nginx@sha256:abc").is_err());
    assert!(validate_tag_target("sha256:0123456789ab").is_err());
    assert!(validate_tag_target("bad target").is_err());
}

#[test]
fn untag_reference_rejects_ids_and_digests() {
    assert!(validate_untag_reference("nginx:1.27").is_ok());
    assert!(validate_untag_reference("nginx").is_ok());
    assert!(validate_untag_reference("sha256:0123456789ab").is_err());
    assert!(validate_untag_reference("0123456789ab").is_err());
    assert!(validate_untag_reference("nginx@sha256:abc").is_err());
}

#[test]
fn history_parser_keeps_layer_rows_and_comments() {
    let section = concat!(
        "sha256:d9e8\t2026-04-17T07:53:24+08:00\tCMD [\"/bin/sh\"]\t0B\tbuildkit.dockerfile.v0\n",
        "<missing>\t2026-04-17T07:53:24+08:00\tADD rootfs.tar / # buildkit\t10.5MB\tcomment\twith tab\n",
    );
    let layers = parse_history_section(section);
    assert_eq!(layers.len(), 2);
    assert_eq!(layers[0].id, "sha256:d9e8");
    assert_eq!(layers[0].comment, "buildkit.dockerfile.v0");
    assert_eq!(layers[0].size_bytes, 0);
    assert_eq!(layers[1].id, "<missing>");
    assert_eq!(layers[1].size_bytes, 10_500_000);
    assert_eq!(layers[1].comment, "comment\twith tab");
}

#[test]
fn history_parser_skips_malformed_lines() {
    assert!(parse_history_section("not enough columns\n\n").is_empty());
    assert!(parse_history_section("\tcreated\tcmd\t0B\tcomment\n").is_empty());
}

#[test]
fn push_argv_is_positional_and_rejects_ids_and_digests() {
    assert_eq!(
        push_args("registry.example.com/team/app:1.0"),
        vec!["push", "registry.example.com/team/app:1.0"]
    );
    assert!(validate_push_reference("registry.example.com/team/app:1.0").is_ok());
    let digest = validate_push_reference("nginx@sha256:abc").unwrap_err();
    assert!(digest.contains("not a digest"), "{digest}");
    let id = validate_push_reference("sha256:0123456789ab").unwrap_err();
    assert!(id.contains("not an image id"), "{id}");
    assert!(validate_push_reference("-f").is_err());
}

#[test]
fn export_argv_pins_o_before_the_image() {
    assert_eq!(
        save_args("nginx:1.27", "/tmp/nginx.tar"),
        vec!["image", "save", "-o", "/tmp/nginx.tar", "nginx:1.27"]
    );
}

#[test]
fn export_path_must_be_absolute_tar_without_traversal() {
    assert!(validate_export_path("/tmp/nginx.tar").is_ok());
    assert!(validate_export_path("/var/backups/app-1.0.TAR").is_ok());
    for (path, needle) in [
        ("relative/app.tar", "expected an absolute path"),
        (
            "/tmp/../etc/app.tar",
            "'..', NUL and newlines are not allowed",
        ),
        ("/tmp/app.zip", "expected a .tar file name"),
        ("/tmp/app", "expected a .tar file name"),
        ("   ", "expected a non-empty absolute path"),
    ] {
        let error = validate_export_path(path).unwrap_err();
        assert!(error.contains(needle), "{path}: {error}");
    }
    let long = format!("/tmp/{}.tar", "x".repeat(5000));
    assert!(validate_export_path(&long).is_err());
}
