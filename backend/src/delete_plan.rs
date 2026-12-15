//! 批量删除的纯规划逻辑：路径规范化、去重、祖先折叠、分片与 `rm` 命令拼装。
//!
//! 所有路径统一经 [`normalize_remote_path`] 归一后拒绝根路径 `/`（整单拒绝，
//! 与 `sudo/removeAll` 拒绝 `/` 一致）；拼装进 shell 命令的每个路径经
//! [`crate::exec::shell_quote`] 单引号转义，并以 `--` 终止选项解析，避免
//! `-rf` 形态的名字被当成选项。本模块不做任何通配或变量展开。
//!
//! 部分逻辑参考 apolloqi123/dbx-plugin-remotex（MIT）。

use std::collections::HashSet;

use serde_json::Value;

use crate::exec::shell_quote;
use crate::model::normalize_remote_path;

/// 单次远端 `rm` 的路径上限：远低于 ARG_MAX，同时把 exec 次数压到最低。
pub(crate) const DELETE_CHUNK_PATHS: usize = 128;

/// normalize + 拒绝 `/`（整单拒绝）+ 去重（`recursive` 取 OR）+ 祖先折叠。
///
/// 同时选中祖先与后代时只保留祖先（`/a` 与 `/a/b` → 只删 `/a`；`/a` 与
/// `/ab` 互不影响）。返回顺序为路径字典序，便于分片稳定。
pub(crate) fn normalize_delete_items(
    items: &[(String, bool)],
) -> Result<Vec<(String, bool)>, String> {
    let mut merged: Vec<(String, bool)> = Vec::new();
    for (path, recursive) in items {
        let path = normalize_remote_path(path)?;
        if path == "/" {
            return Err("Refusing to delete the filesystem root".to_string());
        }
        match merged.iter_mut().find(|(candidate, _)| *candidate == path) {
            Some(existing) => existing.1 |= *recursive,
            None => merged.push((path, *recursive)),
        }
    }
    // 字典序仅用于稳定返回顺序；折叠不能只看相邻项——`/a-b` 会夹在 `/a`
    // 与 `/a/b` 之间，必须按「所有已选祖先」判定（祖先集合 + 逐段上溯）。
    merged.sort_by(|left, right| left.0.cmp(&right.0));
    let selected: HashSet<String> = merged.iter().map(|(path, _)| path.clone()).collect();
    merged.retain(|(path, _)| !has_selected_ancestor(path, &selected));
    Ok(merged)
}

/// sudo 车道用：只关心路径（全部按递归删除处理）。
pub(crate) fn normalize_delete_paths(paths: &[String]) -> Result<Vec<String>, String> {
    let items = paths
        .iter()
        .map(|path| (path.clone(), true))
        .collect::<Vec<_>>();
    Ok(normalize_delete_items(&items)?
        .into_iter()
        .map(|(path, _)| path)
        .collect())
}

/// 递归/非递归分道：recursive 片走 `rm -rf`，非递归片走 `rm -f`（`rm -f`
/// 对目录非零退出 → 整片进逐项回退，非空目录按 `sftp/delete` 语义进
/// `failed`，绝不连带递归删除）。各自保持输入顺序。
pub(crate) fn split_by_recursive(items: &[(String, bool)]) -> (Vec<String>, Vec<String>) {
    let mut recursive = Vec::new();
    let mut plain = Vec::new();
    for (path, is_recursive) in items {
        if *is_recursive {
            recursive.push(path.clone());
        } else {
            plain.push(path.clone());
        }
    }
    (recursive, plain)
}

fn build_rm_command(flags: &str, paths: &[String]) -> String {
    let mut command = format!("rm {flags} --");
    for path in paths {
        command.push(' ');
        command.push_str(&shell_quote(path));
    }
    command
}

/// `rm -rf -- 'p1' 'p2' ...`：每个路径独立单引号转义。
pub(crate) fn build_rm_rf_command(paths: &[String]) -> String {
    build_rm_command("-rf", paths)
}

/// `rm -f -- 'p1' 'p2' ...`：非递归片专用（见 [`split_by_recursive`]）。
pub(crate) fn build_rm_f_command(paths: &[String]) -> String {
    build_rm_command("-f", paths)
}

/// 按 [`DELETE_CHUNK_PATHS`] 切片（空输入得到空集合）。
pub(crate) fn chunk_delete_paths(paths: &[String]) -> Vec<Vec<String>> {
    paths
        .chunks(DELETE_CHUNK_PATHS)
        .map(<[_]>::to_vec)
        .collect()
}

/// `sftp/deleteMany` 参数解包：`{ items: [{ path, recursive? }] }`（camelCase，
/// recursive 缺省 false）。形状不对报错；逐项 path 缺失报错。
pub(crate) fn parse_delete_items(params: &Value) -> Result<Vec<(String, bool)>, String> {
    params
        .get("items")
        .and_then(Value::as_array)
        .ok_or("Missing items".to_string())?
        .iter()
        .map(|value| {
            let path = value
                .get("path")
                .and_then(Value::as_str)
                .ok_or_else(|| "items[].path must be a string".to_string())?
                .to_string();
            let recursive = value
                .get("recursive")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            Ok((path, recursive))
        })
        .collect()
}

/// `sudo/removeMany` 参数解包：`{ paths: [string] }`。
pub(crate) fn parse_delete_paths(params: &Value) -> Result<Vec<String>, String> {
    params
        .get("paths")
        .and_then(Value::as_array)
        .ok_or("Missing paths".to_string())?
        .iter()
        .map(|value| {
            value
                .as_str()
                .map(str::to_string)
                .ok_or_else(|| "paths must be strings".to_string())
        })
        .collect()
}

/// `path` 的任一**按段**祖先是否在已选集合里：逐次裁到最后一个 `/`，
/// 保证 `/ab` 不会被当成 `/a` 的后代（兄弟前缀名互不影响）。
fn has_selected_ancestor(path: &str, selected: &HashSet<String>) -> bool {
    let mut cursor = path;
    while let Some(index) = cursor.rfind('/') {
        // 根路径已在入口拒绝，永远不会出现在集合里。
        if index == 0 {
            return false;
        }
        cursor = &cursor[..index];
        if selected.contains(cursor) {
            return true;
        }
    }
    false
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn items(entries: &[(&str, bool)]) -> Vec<(String, bool)> {
        entries
            .iter()
            .map(|(path, recursive)| ((*path).to_string(), *recursive))
            .collect()
    }

    fn paths(entries: &[&str]) -> Vec<String> {
        entries.iter().map(|path| (*path).to_string()).collect()
    }

    #[test]
    fn collapses_ancestors_but_keeps_sibling_prefixes() {
        let collapsed = normalize_delete_items(&items(&[("/a", true), ("/a/b", true)])).unwrap();
        assert_eq!(collapsed, items(&[("/a", true)]));

        let both = normalize_delete_items(&items(&[("/a", true), ("/ab", true)])).unwrap();
        assert_eq!(both, items(&[("/a", true), ("/ab", true)]));
    }

    #[test]
    fn collapses_ancestors_across_interleaved_sibling_names() {
        // 回归：`/a-b` 夹在 `/a` 与 `/a/b` 之间，只比较相邻保留项会漏折叠。
        let collapsed =
            normalize_delete_items(&items(&[("/a", true), ("/a-b", true), ("/a/b", true)]))
                .unwrap();
        assert_eq!(collapsed, items(&[("/a", true), ("/a-b", true)]));

        let mixed = normalize_delete_items(&items(&[
            ("/a", true),
            ("/ab", true),
            ("/a/b", true),
            ("/ab/c", true),
        ]))
        .unwrap();
        assert_eq!(mixed, items(&[("/a", true), ("/ab", true)]));
    }

    #[test]
    fn deduplicates_and_ors_recursive() {
        let merged = normalize_delete_items(&items(&[
            ("/home/u", false),
            ("/home/u", true),
            ("/home//a.txt", false),
        ]))
        .unwrap();
        assert_eq!(merged, items(&[("/home/a.txt", false), ("/home/u", true)]));
    }

    #[test]
    fn normalizes_dot_segments_before_collapsing() {
        // `//` 与 `/./` 归一后只剩根 → 整单拒绝；`/a/./b` 归一为 `/a/b` 被折叠。
        assert!(normalize_delete_items(&items(&[("//", true), ("/x", true)])).is_err());
        assert!(normalize_delete_items(&items(&[("/./", false)])).is_err());
        let collapsed = normalize_delete_items(&items(&[("/a/./b", true), ("/a", false)])).unwrap();
        assert_eq!(collapsed, items(&[("/a", false)]));
    }

    #[test]
    fn rejects_root_empty_and_nul() {
        assert!(normalize_delete_items(&items(&[("/", true)])).is_err());
        assert!(normalize_delete_items(&items(&[("", false)])).is_err());
        assert!(normalize_delete_items(&items(&[("/a\0b", false)])).is_err());
        assert!(normalize_delete_paths(&paths(&["/"])).is_err());
        // 根拒绝是整单拒绝：即便只有一个根路径，其余合法项也不放行。
        let rejected = normalize_delete_items(&items(&[("/ok", true), ("/", true)]));
        assert!(rejected.is_err());
    }

    #[test]
    fn quotes_shell_metacharacters() {
        assert_eq!(
            build_rm_rf_command(&paths(&[
                "/home/a b.txt",
                "/home/u's",
                "--help",
                "/home/lf\nbreak",
            ])),
            "rm -rf -- '/home/a b.txt' '/home/u'\\''s' '--help' '/home/lf\nbreak'"
        );
        assert_eq!(
            build_rm_f_command(&paths(&["/x y", "-rf"])),
            "rm -f -- '/x y' '-rf'"
        );
    }

    #[test]
    fn chunks_at_documented_boundary() {
        assert!(chunk_delete_paths(&[]).is_empty());

        let exact: Vec<String> = (0..DELETE_CHUNK_PATHS)
            .map(|index| format!("/p{index}"))
            .collect();
        assert_eq!(chunk_delete_paths(&exact).len(), 1);

        let mut over = exact.clone();
        over.push("/p-over".to_string());
        assert_eq!(chunk_delete_paths(&over).len(), 2);
        assert_eq!(chunk_delete_paths(&over)[1].len(), 1);
    }

    #[test]
    fn sudo_paths_collapse_and_keep_order() {
        let normalized =
            normalize_delete_paths(&paths(&["/var/log/app/old", "/var/log/app", "/tmp/a"]))
                .unwrap();
        assert_eq!(normalized, paths(&["/tmp/a", "/var/log/app"]));
    }

    #[test]
    fn splits_recursive_and_plain_lanes_preserving_order() {
        let (recursive, plain) = split_by_recursive(&items(&[
            ("/f1", false),
            ("/d1", true),
            ("/f2", false),
            ("/d2", true),
        ]));
        assert_eq!(recursive, paths(&["/d1", "/d2"]));
        assert_eq!(plain, paths(&["/f1", "/f2"]));
    }

    #[test]
    fn parses_delete_items_shapes() {
        let params = json!({
            "sessionId": "s1",
            "items": [
                { "path": "/a", "recursive": true },
                { "path": "/b" },
            ]
        });
        let parsed = parse_delete_items(&params).unwrap();
        assert_eq!(parsed, items(&[("/a", true), ("/b", false)]));

        assert!(parse_delete_items(&json!({})).is_err());
        assert!(parse_delete_items(&json!({ "items": "nope" })).is_err());
        assert!(parse_delete_items(&json!({ "items": [{ "recursive": true }] })).is_err());
        assert!(parse_delete_items(&json!({ "items": [42] })).is_err());
    }

    #[test]
    fn parses_delete_paths_shapes() {
        let params = json!({ "sessionId": "s1", "paths": ["/a", "/b"] });
        assert_eq!(parse_delete_paths(&params).unwrap(), paths(&["/a", "/b"]));

        assert!(parse_delete_paths(&json!({})).is_err());
        assert!(parse_delete_paths(&json!({ "paths": [1] })).is_err());
        assert!(parse_delete_paths(&json!({ "paths": "nope" })).is_err());
    }
}
