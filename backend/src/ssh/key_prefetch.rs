//! #326：私钥解码与网络往返重叠（纯 CPU 预解码）。
//!
//! 口令加密的 OpenSSH 私钥用 bcrypt-pbkdf（默认 16 轮）派生密钥，解码要 ~140ms
//! 的 CPU（release 构建）。旧流程在 `none` 探测**返回之后**才内联解码：先等 2 个
//! RTT 的网络，再做 CPU 活。解码与服务端无关，所以把它挪到拨号之前并行起步，
//! 等认证真正需要密钥时结果通常早已就绪。
//!
//! 语义不变的边界（逐点）：
//! - 只预取**纯计算**：读私钥文本（`resolve_private_key_text`，与内联路径是同一个
//!   函数）+ 用连接里已存的口令解码（`decode_secret_key`，同一个函数、同样输入）。
//!   **不**预取 `passphrase_command`（会执行本地命令）与 `password_command`——
//!   这类有副作用的步骤仍按原时机、原顺序执行。
//! - 只在「私钥是第一个会被尝试的方式」时预取：`private-key` 与 `private-key-password`，
//!   并且连接里存了口令（否则解码近乎免费，没必要）。`auto`（口令先行）与 `agent`
//!   不预取，避免白算。
//! - 结果在原位置消费：读文件失败 / 解码失败的错误**文案与出现时机**不变（仍在
//!   `none` 探测之后、认证链里报出）；服务端 `none` 直接放行时预取结果被丢弃，
//!   错误不会外露、认证请求序列不变（见 auth_order_tests.rs）。
//! - 预取任务异常（被取消 / panic）时退回内联路径，行为与改动前一致；环境变量
//!   `DBX_SSH_DISABLE_KEY_PREFETCH` 可整体关闭预取（降级开关）。
//! - 认证请求的发送顺序、方法选择、none 广告门槛完全不经过本模块。

use super::auth_key::resolve_private_key_text;
use super::*;

/// 降级开关的环境变量名，见 [`KeyPrefetch::start`]。
pub(super) const DISABLE_ENV: &str = "DBX_SSH_DISABLE_KEY_PREFETCH";

/// 与 `authenticate_private_key_prefetched` 内联步骤逐字一致的两个产物。
pub(super) struct PrefetchedKey {
    pub(super) key_text: String,
    pub(super) decoded: Result<russh::keys::PrivateKey, russh::keys::Error>,
}

/// 在途的预取。被丢弃（拨号失败 / none 放行 / 取消）时取消尚未完成的异步部分；
/// 已进入 `spawn_blocking` 的解码会自然跑完，结果随后被丢弃。
pub(super) struct KeyPrefetch(Option<tokio::task::JoinHandle<Result<PrefetchedKey, String>>>);

impl KeyPrefetch {
    /// 判定是否值得预取，并起任务。降级开关：环境变量
    /// `DBX_SSH_DISABLE_KEY_PREFETCH`（任意值）关闭预取，回到内联解码的旧流程。
    pub(super) fn start(connection: &StoredConnection) -> Option<Self> {
        Self::start_if(connection, std::env::var_os(DISABLE_ENV).is_none())
    }

    pub(super) fn start_if(connection: &StoredConnection, enabled: bool) -> Option<Self> {
        if !enabled || !Self::worthwhile(connection) {
            return None;
        }
        let connection = connection.clone();
        Some(Self(Some(tokio::spawn(async move {
            let key_text = resolve_private_key_text(&connection).await?;
            let passphrase = connection.private_key_passphrase.clone();
            let text = key_text.clone();
            let decoded = tokio::task::spawn_blocking(move || {
                decode_secret_key(&text, Some(passphrase.as_str()))
            })
            .await
            .map_err(|error| format!("private key decode task failed: {error}"))?;
            Ok(PrefetchedKey { key_text, decoded })
        }))))
    }

    /// 预取的适用条件（纯函数，单测直接覆盖）。
    pub(super) fn worthwhile(connection: &StoredConnection) -> bool {
        matches!(
            connection.authentication,
            AuthenticationMethod::PrivateKey | AuthenticationMethod::PrivateKeyPassword
        ) && !connection.private_key_passphrase.is_empty()
    }

    #[cfg(test)]
    pub(super) fn from_task(task: tokio::task::JoinHandle<Result<PrefetchedKey, String>>) -> Self {
        Self(Some(task))
    }

    /// 取结果。`None` 表示任务异常（取消 / panic），调用方退回内联路径。
    pub(super) async fn finish(mut self) -> Option<Result<PrefetchedKey, String>> {
        match self.0.take() {
            Some(task) => task.await.ok(),
            None => None,
        }
    }
}

impl Drop for KeyPrefetch {
    fn drop(&mut self) {
        if let Some(task) = self.0.take() {
            task.abort();
        }
    }
}
