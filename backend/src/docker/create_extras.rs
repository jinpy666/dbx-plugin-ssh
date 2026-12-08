//! 容器创建的可选身份参数（`--user` / `--workdir` / `--label`）。
//! 从 `container_ops` 拆出以守住单文件行数预算；校验规则与创建表单一致，
//! 标签值不进入审计文本。

use std::collections::BTreeMap;

use crate::docker;

pub const MAX_LABELS: usize = 64;

fn validate_user(user: &str) -> Result<(), String> {
    let valid = user.len() <= 128
        && user
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'.' | b'-' | b':'));
    if valid {
        return Ok(());
    }
    Err(format!(
        "Invalid user '{user}': expected name[:group] with letters, digits and _ . - :"
    ))
}

fn validate_label_key(key: &str) -> Result<(), String> {
    let valid = (1..=256).contains(&key.len())
        && key
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'.' | b'-' | b'/'));
    if valid {
        return Ok(());
    }
    Err(format!(
        "Invalid label key '{key}': expected letters, digits and _ . - / (1-256 chars)"
    ))
}

fn validate_label_value(key: &str, value: &str) -> Result<(), String> {
    if value.contains('\0') {
        return Err(format!("Label '{key}' must not contain NUL bytes"));
    }
    if value.len() > 4096 {
        return Err(format!("Label '{key}' is too long (max 4096 bytes)"));
    }
    Ok(())
}

/// Appends the optional identity flags after `--restart`; callers own the
/// fixed create/run arguments around them.
pub fn append_identity_args(
    args: &mut Vec<String>,
    user: &str,
    working_dir: &str,
    labels: &BTreeMap<String, String>,
) -> Result<(), String> {
    let user = user.trim();
    if !user.is_empty() {
        validate_user(user)?;
        args.push("--user".to_string());
        args.push(user.to_string());
    }
    let working_dir = working_dir.trim();
    if !working_dir.is_empty() {
        let normalized = docker::normalize_container_path(working_dir)?;
        args.push("--workdir".to_string());
        args.push(normalized);
    }
    if labels.len() > MAX_LABELS {
        return Err(format!("Too many labels (max {MAX_LABELS})"));
    }
    for (key, value) in labels {
        validate_label_key(key)?;
        validate_label_value(key, value)?;
        args.push("--label".to_string());
        args.push(format!("{key}={value}"));
    }
    Ok(())
}
