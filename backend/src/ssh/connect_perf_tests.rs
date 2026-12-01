//! #326 连接耗时回归：不发 EXT_INFO 的服务端上，非 RSA 私钥登录不得空等 1 秒；
//! 提示符形状识别与 RSA 探测判定的纯函数覆盖。

use super::*;
use russh::keys::ssh_key::private::{Ed25519Keypair, Ed25519PrivateKey};
use russh::keys::ssh_key::{Algorithm, LineEnding};
use russh::server::{Auth, ChannelOpenHandle, Msg, Server as _, Session};
use russh::{kex, Channel, MethodKind, MethodSet};
use std::borrow::Cow;

fn ed25519_key(seed: u8) -> russh::keys::PrivateKey {
    russh::keys::PrivateKey::from(Ed25519Keypair::from_seed(
        &[seed; Ed25519PrivateKey::BYTE_SIZE],
    ))
}

#[derive(Clone)]
struct NoExtInfoServer;

impl russh::server::Server for NoExtInfoServer {
    type Handler = Self;
    fn new_client(&mut self, _peer: Option<std::net::SocketAddr>) -> Self {
        Self
    }
}

impl russh::server::Handler for NoExtInfoServer {
    type Error = russh::Error;

    async fn auth_none(&mut self, _user: &str) -> Result<Auth, Self::Error> {
        Ok(Auth::reject())
    }

    async fn auth_publickey(
        &mut self,
        _user: &str,
        _key: &russh::keys::ssh_key::PublicKey,
    ) -> Result<Auth, Self::Error> {
        Ok(Auth::Accept)
    }

    async fn channel_open_session(
        &mut self,
        _channel: Channel<Msg>,
        reply: ChannelOpenHandle,
        _session: &mut Session,
    ) -> Result<(), Self::Error> {
        reply.accept().await;
        Ok(())
    }
}

struct AcceptAnyHostKey;

impl client::Handler for AcceptAnyHostKey {
    type Error = russh::Error;

    async fn check_server_key(
        &mut self,
        _key: &russh::keys::ssh_key::PublicKey,
    ) -> Result<bool, Self::Error> {
        Ok(true)
    }
}

/// 起一个「不广播 ext-info-s」的服务端（模拟 Dropbear / 老 OpenSSH / 网络设备）。
async fn spawn_no_ext_info_server() -> (u16, tokio::task::JoinHandle<()>) {
    let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
        .await
        .expect("bind");
    let port = listener.local_addr().expect("addr").port();
    let mut preferred = russh::Preferred::default();
    preferred.kex = Cow::Owned(
        preferred
            .kex
            .iter()
            .copied()
            .filter(|name| *name != kex::EXTENSION_SUPPORT_AS_SERVER)
            .collect(),
    );
    let mut methods = MethodSet::empty();
    methods.push(MethodKind::PublicKey);
    let config = Arc::new(russh::server::Config {
        methods,
        keys: vec![ed25519_key(7)],
        preferred,
        auth_rejection_time: Duration::from_millis(5),
        auth_rejection_time_initial: Some(Duration::from_millis(5)),
        ..Default::default()
    });
    let mut server = NoExtInfoServer;
    let task = tokio::spawn(async move {
        let _ = server.run_on_socket(config, &listener).await;
    });
    (port, task)
}

fn key_connection_on(port: u16, private_key_text: &str) -> StoredConnection {
    StoredConnection::from_lifecycle_params(&json!({
        "connection": {
            "id": "perf-key",
            "host": "127.0.0.1",
            "port": port,
            "username": "perf",
            "external_config": { "authentication": "private-key" },
            "connection_secrets": { "private_key": private_key_text }
        }
    }))
    .expect("connection")
}

/// 一个「不会发 EXT_INFO」的连接：客户端不声明 ext-info-c，服务端按 RFC 8308 就不会发
/// server-sig-algs——这正是 Dropbear / 老 OpenSSH / 网络设备给 russh 的处境。
async fn connect_without_ext_info(port: u16) -> client::Handle<AcceptAnyHostKey> {
    let mut preferred = russh::Preferred::default();
    preferred.kex = Cow::Owned(
        preferred
            .kex
            .iter()
            .copied()
            .filter(|name| *name != kex::EXTENSION_SUPPORT_AS_CLIENT)
            .collect(),
    );
    let config = Arc::new(client::Config {
        preferred,
        ..Default::default()
    });
    let stream = TcpStream::connect(("127.0.0.1", port)).await.expect("tcp");
    client::connect_stream(config, stream, AcceptAnyHostKey)
        .await
        .expect("handshake")
}

#[tokio::test]
async fn non_rsa_keys_skip_the_ext_info_wait_that_costs_a_full_second() {
    let (port, server) = spawn_no_ext_info_server().await;
    let handle = connect_without_ext_info(port).await;

    // 修复后的路径：非 RSA 密钥 needed=false，立即返回。
    let started = std::time::Instant::now();
    let skipped = rsa_hash_if_needed(&handle, false).await;
    let skipped_elapsed = started.elapsed();

    // 对照组（修复前对所有密钥都走这条）：russh 白等满 1 秒。
    let started = std::time::Instant::now();
    let probed = rsa_hash_if_needed(&handle, true).await;
    let probed_elapsed = started.elapsed();
    server.abort();

    assert_eq!(skipped, None);
    assert_eq!(probed, None);
    assert!(
        skipped_elapsed < Duration::from_millis(50),
        "skip path took {skipped_elapsed:?}"
    );
    assert!(
        probed_elapsed >= Duration::from_millis(900),
        "control: expected the ~1s EXT_INFO wait, got {probed_elapsed:?}"
    );
}

#[tokio::test]
async fn ed25519_login_succeeds_against_a_publickey_only_server() {
    let (port, server) = spawn_no_ext_info_server().await;
    let key_text = ed25519_key(42)
        .to_openssh(LineEnding::LF)
        .expect("encode key")
        .to_string();
    let connection = key_connection_on(port, &key_text);
    let runtime = Arc::new(
        SshRuntime::new(std::env::temp_dir().join(format!("dbx-connperf-{}", Uuid::new_v4())))
            .with_auto_trust_keys(),
    );
    let result = runtime.connect_headless(&connection).await;
    server.abort();
    result.expect("ed25519 login must succeed");
}

#[test]
fn rsa_probe_is_only_needed_for_rsa_like_algorithms() {
    assert!(!rsa_hash_probe_needed(Algorithm::Ed25519));
    assert!(!rsa_hash_probe_needed(Algorithm::Dsa));
    assert!(!rsa_hash_probe_needed(Algorithm::Ecdsa {
        curve: russh::keys::ssh_key::EcdsaCurve::NistP256
    }));
    assert!(rsa_hash_probe_needed(Algorithm::Rsa { hash: None }));
}

#[test]
fn prompt_shapes_get_the_fast_settle_window() {
    use terminal_stream::{
        prompt_settle_for, tail_looks_like_prompt, PROMPT_TAIL_SETTLE, PROMPT_TAIL_SETTLE_FAST,
    };
    for prompt in [
        &b"Last login: Mon\r\nuser@host:~$ "[..],
        b"root@h:/etc# ",
        b"bench% ",
        b"PS> ",
        // zsh 在提示符后追加的控制序列（bracketed paste / 光标）。
        b"bench% \x1b[?2004h",
        b"user@h ~ $ \x1b[?1h\x1b=",
        b"\x1b]0;title\x07user@h:~$ ",
        "\u{276f} ".as_bytes(),
    ] {
        assert!(tail_looks_like_prompt(prompt), "{prompt:?}");
        assert_eq!(
            prompt_settle_for(prompt),
            PROMPT_TAIL_SETTLE_FAST,
            "{prompt:?}"
        );
    }
    for not_prompt in [
        &b""[..],
        b"Welcome to Ubuntu 22.04\r\n",
        b"Welcome to Ubuntu 22.04 LTS (GNU/Linux 5.15",
        b"cost: $5",
        b"\x1b[1mbold banner text",
        b"user@host:~$",
    ] {
        assert!(!tail_looks_like_prompt(not_prompt), "{not_prompt:?}");
        assert_eq!(
            prompt_settle_for(not_prompt),
            PROMPT_TAIL_SETTLE,
            "{not_prompt:?}"
        );
    }
}
