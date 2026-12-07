//! 本机（`target: "local"`）资源清单与引擎概览：argv 直呼容器 CLI，无
//! shell；端点经 DOCKER_HOST/CONTAINER_HOST 环境变量下发。与远端采集
//! 组装同一份 marker 文本，复用 [`super::resources`] 的解析器。

use serde_json::Value;

use super::local::{find_local_cli, run_local};
use super::parse::is_daemon_permission_failure;
use super::resources::{
    self, resources_payload, ResourceKind, IMAGES_FORMAT, IMAGES_FORMAT_LEGACY, NETWORKS_FORMAT,
    NETWORKS_FORMAT_LEGACY, RESOURCES_TIMEOUT, VOLUMES_FORMAT, VOLUMES_FORMAT_LEGACY,
};
use super::resources_engine::{engine_payload, engine_unavailable_payload};
use super::{EngineConfig, LIST_TIMEOUT};

fn image_args(modern: bool) -> Vec<&'static str> {
    vec![
        "images",
        "--no-trunc",
        "--format",
        if modern {
            IMAGES_FORMAT
        } else {
            IMAGES_FORMAT_LEGACY
        },
    ]
}

fn volume_args(modern: bool) -> Vec<&'static str> {
    vec![
        "volume",
        "ls",
        "--format",
        if modern {
            VOLUMES_FORMAT
        } else {
            VOLUMES_FORMAT_LEGACY
        },
    ]
}

fn network_args(modern: bool) -> Vec<&'static str> {
    vec![
        "network",
        "ls",
        "--format",
        if modern {
            NETWORKS_FORMAT
        } else {
            NETWORKS_FORMAT_LEGACY
        },
    ]
}

fn resource_args(kind: ResourceKind, modern: bool) -> Vec<&'static str> {
    match kind {
        ResourceKind::Images => image_args(modern),
        ResourceKind::Volumes => volume_args(modern),
        ResourceKind::Networks => network_args(modern),
    }
}

enum LocalProbe {
    /// CLI 未安装（或显式路径不存在）。
    Missing,
    /// CLI 在，但 daemon 不可达；bool = found-but-denied（docker 组提示）。
    Unavailable(bool),
    Ready(std::path::PathBuf),
}

async fn probe_local(engine: &EngineConfig) -> Result<LocalProbe, String> {
    let Some(cli) = find_local_cli(&engine.cli) else {
        return Ok(LocalProbe::Missing);
    };
    let (code, output) = run_local(
        &cli,
        &["info", "--format", "{{.ServerVersion}}"],
        LIST_TIMEOUT,
        engine.endpoint.as_deref(),
    )
    .await?;
    if code != 0 {
        return Ok(LocalProbe::Unavailable(is_daemon_permission_failure(
            code, &output,
        )));
    }
    Ok(LocalProbe::Ready(cli))
}

pub async fn collect_resources_local(
    engine: &EngineConfig,
    kind: ResourceKind,
) -> Result<Value, String> {
    let cli = match probe_local(engine).await? {
        LocalProbe::Missing => return Ok(kind.unavailable_payload(false)),
        LocalProbe::Unavailable(needs_sudo) => return Ok(kind.unavailable_payload(needs_sudo)),
        LocalProbe::Ready(cli) => cli,
    };
    let (modern_code, modern_output) = run_local(
        &cli,
        &resource_args(kind, true),
        RESOURCES_TIMEOUT,
        engine.endpoint.as_deref(),
    )
    .await?;
    let section = if modern_code != 0 || modern_output.trim().is_empty() {
        // 老 CLI 的字段缺失会让整行模板以非 0 退出或输出为空，与「资源为空」
        // 同形；与远端脚本一样用 legacy 模板重采并打标记。
        let (legacy_code, legacy_output) = run_local(
            &cli,
            &resource_args(kind, false),
            RESOURCES_TIMEOUT,
            engine.endpoint.as_deref(),
        )
        .await?;
        if legacy_code != 0 {
            return Ok(
                kind.unavailable_payload(is_daemon_permission_failure(legacy_code, &legacy_output))
            );
        }
        format!("{}\n{legacy_output}", kind.legacy_marker())
    } else {
        modern_output
    };
    Ok(resources_payload(
        &format!(
            "DBXDOCKER_PROBE\ndocker-found\ndaemon-ok\n{}\n{section}",
            kind.marker()
        ),
        kind,
    ))
}

pub async fn collect_engine_local(engine: &EngineConfig) -> Result<Value, String> {
    let cli = match probe_local(engine).await? {
        LocalProbe::Missing => return Ok(engine_unavailable_payload(false)),
        LocalProbe::Unavailable(needs_sudo) => return Ok(engine_unavailable_payload(needs_sudo)),
        LocalProbe::Ready(cli) => cli,
    };
    let (_, version) = run_local(
        &cli,
        &["version", "--format", "{{json .}}"],
        RESOURCES_TIMEOUT,
        engine.endpoint.as_deref(),
    )
    .await?;
    let (info_code, info) = run_local(
        &cli,
        &["info", "--format", "{{json .}}"],
        RESOURCES_TIMEOUT,
        engine.endpoint.as_deref(),
    )
    .await?;
    if info_code != 0 {
        return Ok(engine_unavailable_payload(is_daemon_permission_failure(
            info_code, &info,
        )));
    }
    let (_, df) = run_local(
        &cli,
        &["system", "df"],
        RESOURCES_TIMEOUT,
        engine.endpoint.as_deref(),
    )
    .await?;
    Ok(engine_payload(&format!(
        "DBXDOCKER_PROBE\ndocker-found\ndaemon-ok\nDBXDOCKER_VERSION\n{version}\nDBXDOCKER_INFO\n{info}\nDBXDOCKER_DF\n{df}"
    )))
}

/// Local removal: same verbs as the remote path, argv direct. No read-only
/// or sudo semantics apply to the machine the sidecar runs on.
pub async fn remove_resource_local(
    engine: &EngineConfig,
    kind: ResourceKind,
    id: &str,
) -> Result<Value, String> {
    resources::validate_resource_id(kind, id)?;
    let cli = find_local_cli(&engine.cli)
        .ok_or_else(|| format!("{} CLI not found on this machine", engine.cli))?;
    let args = match kind {
        ResourceKind::Images => vec!["image", "rm", id],
        ResourceKind::Volumes => vec!["volume", "rm", id],
        ResourceKind::Networks => vec!["network", "rm", id],
    };
    let (exit_code, output) =
        run_local(&cli, &args, RESOURCES_TIMEOUT, engine.endpoint.as_deref()).await?;
    if exit_code == 0 {
        return Ok(serde_json::json!({ "success": true, "id": id, "output": output }));
    }
    if is_daemon_permission_failure(exit_code, &output) {
        return Err(format!(
            "{} {}: {output}. Local container access needs daemon permission: \
             start Docker Desktop/OrbStack/Podman Desktop, or add your user to \
             the docker group.",
            engine.cli,
            kind.remove_verb()
        ));
    }
    Err(format!(
        "{} {} failed (exit {}): {}",
        engine.cli,
        kind.remove_verb(),
        exit_code,
        output
    ))
}
