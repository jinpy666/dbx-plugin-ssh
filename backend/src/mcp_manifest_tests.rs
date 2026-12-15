//! manifest.json 的 `mcp` 贡献 ↔ sidecar 工具目录契约测试（W05，宿主外部 MCP 面）。
//!
//! manifest 的 `mcp` 贡献是宿主发现本插件 MCP 工具面的唯一事实源（宿主
//! `dbx-core/src/ai/plugin_mcp.rs`：未在 manifest `tools` 里声明 access 的工具
//! 一律不开放）。这里钉住四条契约：
//!
//! 1. `engines.host_api >= 1.5.0`：宿主的 mcp 贡献解析（`external_tools` 引入
//!    于 2026-09-28，`toolsets`/`tools.access` 于 2026-10-28，`deny_unknown_fields`
//!    使更早的宿主把整份 manifest 视为不可读）；`SUPPORTED_PLUGIN_HOST_API_VERSION`
//!    1.5.0 自 2026-11-20 起被宿主声明（发行版 0.6.72+），是首个保证完整解析
//!    本贡献全部字段的宿主口径。上移前下限 `>=1.0.0` 已在 2026-10-28 随
//!    manifest 声明 mcp 贡献失真（可解析该贡献的宿主都 ≥ 1.4.0）。
//! 2. 贡献形状符合宿主 `plugins/manifest.schema.json`（`deny_unknown_fields`：
//!    未知字段即整份 manifest 不可读，形状漂移等于插件下架）。
//! 3. `access` 等级与内部危险分类一致：可证明只读的工具标 `read`（双向），
//!    只读连接拒绝的工具至少 `write`，任意远程命令族是 `full`（双向）。
//!    access 是宿主授权档位的依据（grant ceiling 逐工具比对），标低 = 宿主
//!    放行危险工具，标高 = 工具在默认只读档不可见。
//! 4. 连接绑定工具必须在目录里声明 `properties.connectionId`：宿主以该属性的
//!    存在与否判定 `injects_connection_id`（→ `requires_connection`），缺失 =
//!    宿主视为无连接工具，外部调用方拿不到连接绑定，调用必然失败。这是
//!    「宿主模式目录」契约——与 stdio `tools/list` 共用 [`mcp::tool_definitions`]，
//!    宿主自行剔除 `connectionId`/`connectionName` 后重组模型可见 schema
//!    （`HOST_BOUND_ARGUMENTS`），插件侧不做第二份目录。

use serde_json::Value;

use crate::mcp::{is_connection_bound_tool, is_write_tool, tool_definitions, TOOL_NAMES};

fn manifest() -> Value {
    serde_json::from_str(include_str!("../../manifest.json")).expect("manifest.json must parse")
}

fn mcp_contribution(manifest: &Value) -> &Value {
    manifest["contributions"]
        .as_array()
        .expect("manifest contributions array")
        .iter()
        .find(|c| c["type"].as_str() == Some("mcp"))
        .expect("manifest must declare the mcp contribution")
}

fn declared_access(manifest: &Value) -> Vec<(&str, &str)> {
    mcp_contribution(manifest)["tools"]
        .as_object()
        .expect("mcp contribution tools map")
        .iter()
        .map(|(name, decl)| {
            (
                name.as_str(),
                decl["access"].as_str().expect("access must be a string"),
            )
        })
        .collect()
}

/// 契约 1：host_api 下限声明「能完整解析本 manifest 的宿主版本」。
#[test]
fn host_api_requires_mcp_capable_hosts() {
    let manifest = manifest();
    assert_eq!(
        manifest["engines"]["host_api"].as_str(),
        Some(">=1.5.0"),
        "engines.host_api 必须是 >=1.5.0：更早的宿主解析不了 mcp 贡献 \
         （unknown variant / deny_unknown_fields），声明 >=1.0.0 等于谎报兼容面"
    );
}

/// 契约 2：贡献形状符合宿主 manifest.schema.json 的 mcpContribution
/// （additionalProperties: false——多一个未知字段，旧宿主就拒整份 manifest）。
#[test]
fn mcp_contribution_shape_matches_host_schema() {
    let manifest = manifest();
    let contribution = mcp_contribution(&manifest);

    // 必填与布尔开关：external_tools 是外部 dbx-mcp 面的唯一准入开关。
    assert_eq!(contribution["external_tools"].as_bool(), Some(true));

    // 贡献级字段白名单（schema：type/id/description/ai_tools/external_tools/
    // toolsets/scope/tools）。
    let allowed = [
        "type",
        "id",
        "description",
        "ai_tools",
        "external_tools",
        "toolsets",
        "scope",
        "tools",
    ];
    for key in contribution
        .as_object()
        .expect("contribution object")
        .keys()
    {
        assert!(
            allowed.contains(&key.as_str()),
            "mcp 贡献出现 schema 之外的字段 '{key}'（deny_unknown_fields：旧宿主拒整份 manifest）"
        );
    }

    // toolsets：id 形如 [a-z0-9][a-z0-9._-]*（≤64），title 非空，字段白名单。
    let toolsets = contribution["toolsets"].as_array().expect("toolsets array");
    let mut ids = Vec::new();
    for toolset in toolsets {
        let object = toolset.as_object().expect("toolset object");
        for key in object.keys() {
            assert!(
                matches!(key.as_str(), "id" | "title" | "description"),
                "toolset 字段 '{key}' 不在 schema 白名单内"
            );
        }
        let id = toolset["id"].as_str().expect("toolset id");
        assert!(
            !id.is_empty() && id.len() <= 64,
            "toolset id 长度越界: {id}"
        );
        let mut chars = id.chars();
        let first = chars.next().expect("nonempty id");
        assert!(
            first.is_ascii_lowercase() || first.is_ascii_digit(),
            "toolset id 首字符须为小写字母/数字: {id}"
        );
        assert!(
            chars.all(|c| c.is_ascii_lowercase()
                || c.is_ascii_digit()
                || c == '.'
                || c == '_'
                || c == '-'),
            "toolset id 含 schema 之外的字符: {id}"
        );
        assert!(
            !toolset["title"].as_str().unwrap_or("").is_empty(),
            "toolset title 不能为空: {id}"
        );
        ids.push(id);
    }
    ids.sort_unstable();
    let before = ids.len();
    ids.dedup();
    assert_eq!(ids.len(), before, "toolset id 重复");

    // tools：≤64 项，每项只允许 {toolset, access}，引用的 toolset 必须已声明。
    let tools = contribution["tools"].as_object().expect("tools map");
    assert!(tools.len() <= 64, "tools 超过 schema 上限 64");
    for (name, decl) in tools {
        for key in decl.as_object().expect("tool decl object").keys() {
            assert!(
                matches!(key.as_str(), "toolset" | "access"),
                "工具 {name} 的声明字段 '{key}' 不在 schema 白名单内"
            );
        }
        if let Some(toolset) = decl["toolset"].as_str() {
            assert!(
                ids.contains(&toolset),
                "工具 {name} 引用未声明的 toolset '{toolset}'"
            );
        }
    }
}

/// 契约 3：access 等级与内部危险分类一致（宿主按 access 设授权档位）。
#[test]
fn access_levels_match_danger_classification() {
    let manifest = manifest();
    let definitions = tool_definitions();
    let read_only_hint = |name: &str| {
        definitions
            .as_array()
            .expect("tool definitions array")
            .iter()
            .find(|tool| tool["name"].as_str() == Some(name))
            .unwrap_or_else(|| panic!("{name} missing from tool_definitions"))["annotations"]
            ["readOnlyHint"]
            .as_bool()
            .unwrap_or_else(|| panic!("{name} lacks readOnlyHint"))
    };
    // 任意远程命令族：命令文本决定效果，能到达任何变更级别 → full。
    const ARBITRARY_EXEC: &[&str] = &[
        "ssh_exec",
        "ssh_exec_sudo",
        "ssh_terminal_input",
        "ssh_run_bg",
    ];
    // 只读连接上被整体拒绝的命令门族（mcp.rs 只读闸：命令文本门 + 写工具门）。
    // 与 mcp.rs 的 `every_tool_is_classified_for_the_read_only_gate` 是同一集合
    // 的两处手抄事实源：任一处增删工具须同步另一处（该测试保证无未分类工具）。
    const COMMAND_GATED: &[&str] = &["ssh_exec", "ssh_terminal_input"];

    for (name, access) in declared_access(&manifest) {
        assert!(
            matches!(access, "read" | "write" | "full"),
            "{name} access 必须是 read/write/full，实际 {access}"
        );
        match access {
            "read" => {
                assert!(
                    read_only_hint(name),
                    "{name} 标 read 但目录 annotations 不是 readOnly：会改远端状态的工具不得标 read"
                );
            }
            "write" | "full" => {
                assert!(
                    !read_only_hint(name),
                    "{name} 标 {access} 但目录 annotations 是 readOnly：分级互相矛盾"
                );
            }
            _ => unreachable!("covered above"),
        }
        // 只读连接拒绝的工具至少是 write（宿主默认只读档放行 read 工具，
        // 标 read 会让拒绝面在宿主侧被静默放行）。
        if is_write_tool(name) || COMMAND_GATED.contains(&name) {
            assert!(
                access != "read",
                "{name} 在只读连接上被拒绝，manifest access 不得低于 write"
            );
        }
        // full 与任意命令族一一对应：新命令族工具漏标 full = 宿主只读档放行；
        // 非命令族标 full = 用户被迫给最高授权档。
        assert_eq!(
            ARBITRARY_EXEC.contains(&name),
            access == "full",
            "{name} 的 full 标注与任意命令族不一致"
        );
    }

    // 覆盖完整性：每个目录工具都有 access 声明（缺声明 = 宿主不开放该工具）。
    let declared: Vec<&str> = declared_access(&manifest).iter().map(|(n, _)| *n).collect();
    for name in TOOL_NAMES {
        assert!(
            declared.contains(name),
            "{name} 在目录里但 manifest 未声明 access"
        );
    }
}

/// 契约 4：连接绑定工具必须在目录里声明 `properties.connectionId`
/// （宿主以该属性判定 injects_connection_id → requires_connection）。
#[test]
fn catalog_declares_connection_binding_for_bound_tools() {
    let definitions = tool_definitions();
    let schema_of = |name: &str| {
        definitions
            .as_array()
            .expect("tool definitions array")
            .iter()
            .find(|tool| tool["name"].as_str() == Some(name))
            .unwrap_or_else(|| panic!("{name} missing from tool_definitions"))["inputSchema"]
            .clone()
    };
    for name in TOOL_NAMES {
        if !is_connection_bound_tool(name) {
            continue;
        }
        let schema = schema_of(name);
        assert!(
            schema["properties"]["connectionId"].is_object(),
            "{name} 是连接绑定工具但目录未声明 properties.connectionId：\
             宿主会把它当无连接工具，外部调用方拿不到连接绑定"
        );
        // 宿主把生命周期 payload 的 connectionId 注入调用参数（call_dbx_with），
        // schema 声明是宿主识别绑定面的信号，也是严格客户端转发参数的前提。
        assert!(
            schema["properties"]["connectionName"].is_object(),
            "{name} 未声明 properties.connectionName：宿主按 HOST_BOUND_ARGUMENTS \
             剔除两参后重组模型 schema，缺声明会让按名选连接的面在宿主侧消失"
        );
    }
}
