//! 认证顺序/结果的特征化回归（会话建立提速的安全网，#326 后续）。
//!
//! 用一个会逐条记录「服务端看到的认证请求」的 russh 服务端，固定住各认证配置
//! （仅密钥 / 仅密码 / 密钥+密码 / Auto / none）在线路上的**请求顺序**与**最终
//! 结果**。这些断言在改动前的代码上就成立；任何让认证多试、少试、换序、绕过广告
//! 门槛的改动（例如省掉 `none` 探测）都会在这里变红。
//!
//! 记录格式：`none`、`password:<值>`、`pk-offer:<key标签>`（公钥查询/探测）、
//! `pk-sign:<key标签>`（带签名的真正认证）、`kbd`。密钥由固定种子展开，口令是测试
//! 常量，不涉及任何真实凭据。

use super::auth_key::normalize_private_key_text;
use super::*;
use russh::keys::ssh_key::private::{Ed25519Keypair, Ed25519PrivateKey};
use russh::keys::ssh_key::LineEnding;
use russh::server::{Auth, ChannelOpenHandle, Msg, Server as _, Session};
use russh::{Channel, MethodKind, MethodSet};

const TEST_PASSWORD: &str = "order-test-secret";

fn seeded_key(seed: u8) -> russh::keys::PrivateKey {
    russh::keys::PrivateKey::from(Ed25519Keypair::from_seed(
        &[seed; Ed25519PrivateKey::BYTE_SIZE],
    ))
}

fn key_text(seed: u8) -> String {
    seeded_key(seed)
        .to_openssh(LineEnding::LF)
        .expect("encode test key")
        .to_string()
}

/// 服务端策略：广告哪些方法、哪些凭据会被接受。
#[derive(Clone)]
struct Policy {
    methods: Vec<MethodKind>,
    accept_none: bool,
    accept_password: bool,
    /// 被接受的密钥种子；其它密钥在探测（`pk-offer`）阶段就被拒。
    accepted_key_seeds: Vec<u8>,
    /// 回复 `none` 探测前人为等待多久（模拟高 RTT）。
    none_delay: Duration,
}

impl Policy {
    fn new(methods: &[MethodKind]) -> Self {
        Self {
            methods: methods.to_vec(),
            accept_none: false,
            accept_password: false,
            accepted_key_seeds: Vec::new(),
            none_delay: Duration::ZERO,
        }
    }
    fn accepting_password(mut self) -> Self {
        self.accept_password = true;
        self
    }
    fn accepting_keys(mut self, seeds: &[u8]) -> Self {
        self.accepted_key_seeds = seeds.to_vec();
        self
    }
    fn accepting_none(mut self) -> Self {
        self.accept_none = true;
        self
    }
    fn with_none_delay(mut self, delay: Duration) -> Self {
        self.none_delay = delay;
        self
    }
}

#[derive(Clone)]
struct RecordingServer {
    policy: Policy,
    log: Arc<Mutex<Vec<String>>>,
}

fn key_tag(key: &russh::keys::ssh_key::PublicKey) -> (String, Option<u8>) {
    for seed in 1..=9u8 {
        if seeded_key(seed).public_key() == key {
            return (format!("key{seed}"), Some(seed));
        }
    }
    ("unknown-key".to_string(), None)
}

impl RecordingServer {
    fn record(&self, entry: impl Into<String>) {
        self.log.lock().unwrap().push(entry.into());
    }
    fn key_gate(&self, key: &russh::keys::ssh_key::PublicKey, stage: &str) -> Auth {
        let (tag, seed) = key_tag(key);
        self.record(format!("{stage}:{tag}"));
        match seed {
            Some(seed) if self.policy.accepted_key_seeds.contains(&seed) => Auth::Accept,
            _ => Auth::reject(),
        }
    }
}

impl russh::server::Server for RecordingServer {
    type Handler = Self;
    fn new_client(&mut self, _peer: Option<std::net::SocketAddr>) -> Self {
        self.clone()
    }
}

impl russh::server::Handler for RecordingServer {
    type Error = russh::Error;

    async fn auth_none(&mut self, _user: &str) -> Result<Auth, Self::Error> {
        self.record("none");
        if !self.policy.none_delay.is_zero() {
            tokio::time::sleep(self.policy.none_delay).await;
        }
        Ok(if self.policy.accept_none {
            Auth::Accept
        } else {
            Auth::reject()
        })
    }

    async fn auth_password(&mut self, _user: &str, password: &str) -> Result<Auth, Self::Error> {
        self.record(format!("password:{password}"));
        Ok(
            if self.policy.accept_password && password == TEST_PASSWORD {
                Auth::Accept
            } else {
                Auth::reject()
            },
        )
    }

    async fn auth_publickey_offered(
        &mut self,
        _user: &str,
        key: &russh::keys::ssh_key::PublicKey,
    ) -> Result<Auth, Self::Error> {
        Ok(self.key_gate(key, "pk-offer"))
    }

    async fn auth_publickey(
        &mut self,
        _user: &str,
        key: &russh::keys::ssh_key::PublicKey,
    ) -> Result<Auth, Self::Error> {
        Ok(self.key_gate(key, "pk-sign"))
    }

    async fn auth_keyboard_interactive<'a>(
        &'a mut self,
        _user: &str,
        _submethods: &str,
        _response: Option<russh::server::Response<'a>>,
    ) -> Result<Auth, Self::Error> {
        self.record("kbd");
        Ok(Auth::reject())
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

async fn spawn_server(
    policy: Policy,
) -> (u16, Arc<Mutex<Vec<String>>>, tokio::task::JoinHandle<()>) {
    let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
        .await
        .expect("bind recording server");
    let port = listener.local_addr().expect("addr").port();
    let mut methods = MethodSet::empty();
    for method in &policy.methods {
        methods.push(*method);
    }
    let config = Arc::new(russh::server::Config {
        methods,
        keys: vec![seeded_key(200)],
        auth_rejection_time: Duration::from_millis(5),
        auth_rejection_time_initial: Some(Duration::from_millis(5)),
        ..Default::default()
    });
    let log = Arc::new(Mutex::new(Vec::new()));
    let mut server = RecordingServer {
        policy,
        log: log.clone(),
    };
    let task = tokio::spawn(async move {
        let _ = server.run_on_socket(config, &listener).await;
    });
    (port, log, task)
}

/// 构造连接：`authentication` 取 `external_config.authentication` 的拼写；`key_seed`
/// 给出则把该种子密钥作为私钥文本放进连接密钥，`password` 为真则配置测试口令。
fn connection(
    port: u16,
    authentication: &str,
    key_text_value: Option<String>,
    password: bool,
) -> StoredConnection {
    let secrets = match key_text_value {
        Some(text) => json!({ "private_key": text }),
        None => json!({}),
    };
    let mut params = json!({
        "connection": {
            "id": "auth-order",
            "name": "auth-order",
            "db_type": "ssh",
            "host": "127.0.0.1",
            "port": port,
            "username": "orderuser",
            "connection_secrets": secrets,
            "external_config": { "authentication": authentication },
        }
    });
    if password {
        params["connection"]["password"] = json!(TEST_PASSWORD);
    }
    StoredConnection::from_lifecycle_params(&params).expect("connection")
}

fn runtime() -> Arc<SshRuntime> {
    let data_dir = std::env::temp_dir().join(format!("dbx-auth-order-{}", Uuid::new_v4()));
    Arc::new(SshRuntime::new(data_dir).with_auto_trust_keys())
}

async fn authenticate(
    policy: Policy,
    build: impl FnOnce(u16) -> StoredConnection,
) -> (Result<(), String>, Vec<String>) {
    let (port, log, server) = spawn_server(policy).await;
    let result = runtime().connect_headless(&build(port)).await.map(|_| ());
    server.abort();
    let seen = log.lock().unwrap().clone();
    (result, seen)
}

fn as_strs(log: &[String]) -> Vec<&str> {
    log.iter().map(String::as_str).collect()
}

fn password_entry() -> String {
    format!("password:{TEST_PASSWORD}")
}

// ---- 仅密钥 -------------------------------------------------------------

#[tokio::test]
async fn private_key_only_probes_none_then_offers_then_signs() {
    let policy = Policy::new(&[MethodKind::PublicKey]).accepting_keys(&[1]);
    let (result, log) = authenticate(policy, |port| {
        connection(port, "private-key", Some(key_text(1)), false)
    })
    .await;
    result.expect("accepted key must log in");
    assert_eq!(as_strs(&log), ["none", "pk-offer:key1", "pk-sign:key1"]);
}

#[tokio::test]
async fn private_key_only_rejection_never_falls_back_to_password() {
    // 服务端同时开放 password 且口令可用——但用户选的是「仅密钥」，被拒后必须
    // 直接报密钥认证失败，绝不静默改用密码。
    let policy = Policy::new(&[MethodKind::PublicKey, MethodKind::Password])
        .accepting_password()
        .accepting_keys(&[1]);
    let (result, log) = authenticate(policy, |port| {
        connection(port, "private-key", Some(key_text(2)), true)
    })
    .await;
    assert_eq!(
        result.expect_err("rejected key"),
        "SSH private-key authentication was rejected"
    );
    assert_eq!(as_strs(&log), ["none", "pk-offer:key2"]);
}

// ---- 仅口令 --------------------------------------------------

#[tokio::test]
async fn password_only_sends_password_after_none_probe() {
    let policy = Policy::new(&[MethodKind::Password]).accepting_password();
    let (result, log) = authenticate(policy, |port| connection(port, "password", None, true)).await;
    result.expect("password accepted");
    assert_eq!(as_strs(&log), ["none".to_string(), password_entry()]);
}

#[tokio::test]
async fn password_only_refuses_to_send_password_when_not_advertised() {
    // 公钥专用主机：none 探测的广告里没有 password / keyboard-interactive，
    // 口令一个字节都不能发出去，错误文案带上服务端实际广告的方法。
    let policy = Policy::new(&[MethodKind::PublicKey]).accepting_keys(&[1]);
    let (result, log) = authenticate(policy, |port| connection(port, "password", None, true)).await;
    let error = result.expect_err("must refuse");
    assert!(
        error.contains("did not advertise password or keyboard-interactive authentication"),
        "{error}"
    );
    assert!(error.contains("server advertises: publickey"), "{error}");
    assert_eq!(as_strs(&log), ["none"], "the password must never be sent");
}

#[tokio::test]
async fn password_only_wrong_password_is_reported_after_a_single_attempt() {
    let policy = Policy::new(&[MethodKind::Password]); // 不接受任何口令
    let (result, log) = authenticate(policy, |port| connection(port, "password", None, true)).await;
    let error = result.expect_err("rejected password");
    assert!(error.to_lowercase().contains("reject"), "{error}");
    assert_eq!(
        as_strs(&log),
        ["none".to_string(), password_entry()],
        "exactly one password attempt"
    );
}

// ---- 密钥 + 口令 -----------------------------------------------

#[tokio::test]
async fn private_key_then_password_uses_password_only_after_key_is_rejected() {
    let policy = Policy::new(&[MethodKind::PublicKey, MethodKind::Password])
        .accepting_password()
        .accepting_keys(&[1]);
    let (result, log) = authenticate(policy, |port| {
        connection(port, "private-key-password", Some(key_text(2)), true)
    })
    .await;
    result.expect("password after rejected key");
    assert_eq!(
        as_strs(&log),
        [
            "none".to_string(),
            "pk-offer:key2".to_string(),
            password_entry()
        ]
    );
}

#[tokio::test]
async fn private_key_then_password_does_not_send_password_when_key_is_accepted() {
    let policy = Policy::new(&[MethodKind::PublicKey, MethodKind::Password])
        .accepting_password()
        .accepting_keys(&[1]);
    let (result, log) = authenticate(policy, |port| {
        connection(port, "private-key-password", Some(key_text(1)), true)
    })
    .await;
    result.expect("key accepted");
    assert_eq!(as_strs(&log), ["none", "pk-offer:key1", "pk-sign:key1"]);
}

// ---- Auto（password → key → keyboard-interactive → agent）-----------------

#[tokio::test]
async fn auto_tries_password_first_and_stops_on_success() {
    let policy = Policy::new(&[MethodKind::Password, MethodKind::PublicKey])
        .accepting_password()
        .accepting_keys(&[1]);
    let (result, log) = authenticate(policy, |port| {
        connection(port, "auto", Some(key_text(1)), true)
    })
    .await;
    result.expect("auto password stage");
    assert_eq!(as_strs(&log), ["none".to_string(), password_entry()]);
}

#[tokio::test]
async fn auto_falls_through_from_rejected_password_to_key() {
    let policy = Policy::new(&[MethodKind::Password, MethodKind::PublicKey]).accepting_keys(&[1]);
    let (result, log) = authenticate(policy, |port| {
        connection(port, "auto", Some(key_text(1)), true)
    })
    .await;
    result.expect("auto key stage");
    assert_eq!(
        as_strs(&log),
        [
            "none".to_string(),
            password_entry(),
            "pk-offer:key1".to_string(),
            "pk-sign:key1".to_string()
        ]
    );
}

#[tokio::test]
async fn auto_skips_password_stage_when_server_does_not_advertise_it() {
    // none 探测的广告驱动 Auto 的口令阶段门：公钥专用主机上口令阶段被跳过、
    // 一个字节都不发，直接走密钥。
    let policy = Policy::new(&[MethodKind::PublicKey]).accepting_keys(&[1]);
    let (result, log) = authenticate(policy, |port| {
        connection(port, "auto", Some(key_text(1)), true)
    })
    .await;
    result.expect("auto key stage");
    assert_eq!(as_strs(&log), ["none", "pk-offer:key1", "pk-sign:key1"]);
}

// ---- none 相关语义 --------------------------------------------------------

#[tokio::test]
async fn server_accepting_none_logs_in_before_any_credential_is_touched() {
    // 开放（none 即放行）的服务端：旧行为是 none 一过就登录成功，私钥文本
    // 根本不会被读取/解码，口令也不会被发送。省掉 none 探测的改动会让这里变红。
    for (authentication, secret, password) in [
        ("private-key", Some("not a private key".to_string()), false),
        ("password", None, true),
        (
            "private-key-password",
            Some("not a private key".to_string()),
            true,
        ),
        ("auto", Some("not a private key".to_string()), true),
    ] {
        let policy = Policy::new(&[MethodKind::PublicKey]).accepting_none();
        let (result, log) = authenticate(policy, |port| {
            connection(port, authentication, secret.clone(), password)
        })
        .await;
        result.unwrap_or_else(|error| panic!("{authentication}: {error}"));
        assert_eq!(as_strs(&log), ["none"], "{authentication}");
    }
}

#[tokio::test]
async fn explicit_none_authentication_reports_rejection_after_one_probe() {
    let policy = Policy::new(&[MethodKind::PublicKey]).accepting_keys(&[1]);
    let (result, log) = authenticate(policy, |port| connection(port, "none", None, false)).await;
    assert_eq!(
        result.expect_err("none rejected"),
        "SSH server rejected unauthenticated access"
    );
    assert_eq!(as_strs(&log), ["none"]);
}

// ---- 口令加密的私钥（存了口令）：解码是纯 CPU 工作，可与网络往返重叠，
// ---- 但线路请求顺序、错误文案与「none 放行时不暴露解码错误」都必须不变。

const TEST_PASSPHRASE: &str = "order-test-passphrase";

/// 用给定 bcrypt 轮数加密的 OpenSSH 私钥文本（默认 16 轮在 debug 构建里太慢）。
fn encrypted_key_text(seed: u8, passphrase: &str, rounds: u32) -> String {
    use russh::keys::ssh_key::{Cipher, Kdf};
    seeded_key(seed)
        .encrypt_with(
            Cipher::Aes256Ctr,
            Kdf::Bcrypt {
                salt: vec![7u8; 16],
                rounds,
            },
            0x0102_0304,
            passphrase,
        )
        .expect("encrypt test key")
        .to_openssh(LineEnding::LF)
        .expect("encode encrypted key")
        .to_string()
}

fn connection_with(
    port: u16,
    authentication: &str,
    secrets: Value,
    external_extra: Value,
) -> StoredConnection {
    let mut external = json!({ "authentication": authentication });
    if let (Some(target), Some(extra)) = (external.as_object_mut(), external_extra.as_object()) {
        for (key, value) in extra {
            target.insert(key.clone(), value.clone());
        }
    }
    let mut params = json!({
        "connection": {
            "id": "auth-order",
            "name": "auth-order",
            "db_type": "ssh",
            "host": "127.0.0.1",
            "port": port,
            "username": "orderuser",
            "connection_secrets": secrets,
            "external_config": external,
        }
    });
    if matches!(authentication, "password" | "private-key-password") {
        params["connection"]["password"] = json!(TEST_PASSWORD);
    }
    StoredConnection::from_lifecycle_params(&params).expect("connection")
}

fn passphrase_secrets(text: &str, passphrase: &str) -> Value {
    json!({ "private_key": text, "private_key_passphrase": passphrase })
}

#[tokio::test]
async fn encrypted_key_with_stored_passphrase_logs_in_in_the_usual_order() {
    for authentication in ["private-key", "private-key-password"] {
        let policy = Policy::new(&[MethodKind::PublicKey]).accepting_keys(&[1]);
        let text = encrypted_key_text(1, TEST_PASSPHRASE, 4);
        let (result, log) = authenticate(policy, |port| {
            connection_with(
                port,
                authentication,
                passphrase_secrets(&text, TEST_PASSPHRASE),
                json!({}),
            )
        })
        .await;
        result.unwrap_or_else(|error| panic!("{authentication}: {error}"));
        assert_eq!(
            as_strs(&log),
            ["none", "pk-offer:key1", "pk-sign:key1"],
            "{authentication}"
        );
    }
}

#[tokio::test]
async fn wrong_stored_passphrase_fails_with_the_decode_error_after_the_none_probe() {
    // 解码失败直接终止认证链（含 private-key-password：不会静默改发口令），
    // 服务端只见到 none 探测，一个公钥请求都没有。
    let text = encrypted_key_text(1, TEST_PASSPHRASE, 4);
    let normalized = normalize_private_key_text(&text);
    let decode_error = decode_secret_key(&normalized, Some("wrong-passphrase")).unwrap_err();
    let expected = private_key_decode_failure(&normalized, &decode_error, true);
    for authentication in ["private-key", "private-key-password"] {
        let policy = Policy::new(&[MethodKind::PublicKey, MethodKind::Password])
            .accepting_password()
            .accepting_keys(&[1]);
        let (result, log) = authenticate(policy, |port| {
            connection_with(
                port,
                authentication,
                passphrase_secrets(&text, "wrong-passphrase"),
                json!({}),
            )
        })
        .await;
        assert_eq!(
            result.expect_err("wrong passphrase"),
            expected,
            "{authentication}"
        );
        assert_eq!(as_strs(&log), ["none"], "{authentication}");
    }
}

#[tokio::test]
async fn none_accepting_server_never_surfaces_a_wrong_passphrase() {
    let text = encrypted_key_text(1, TEST_PASSPHRASE, 4);
    let policy = Policy::new(&[MethodKind::PublicKey]).accepting_none();
    let (result, log) = authenticate(policy, |port| {
        connection_with(
            port,
            "private-key",
            passphrase_secrets(&text, "wrong-passphrase"),
            json!({}),
        )
    })
    .await;
    result.expect("none success must win before the key is ever needed");
    assert_eq!(as_strs(&log), ["none"]);
}

#[tokio::test]
async fn missing_key_file_with_stored_passphrase_reports_the_read_error() {
    let missing = std::env::temp_dir().join(format!("dbx-no-such-key-{}", Uuid::new_v4()));
    let policy = Policy::new(&[MethodKind::PublicKey]).accepting_keys(&[1]);
    let (result, log) = authenticate(policy, |port| {
        connection_with(
            port,
            "private-key",
            json!({ "private_key_passphrase": TEST_PASSPHRASE }),
            json!({ "private_key_path": missing.display().to_string() }),
        )
    })
    .await;
    let error = result.expect_err("missing key file");
    assert!(
        error.starts_with("Failed to read SSH private key '"),
        "{error}"
    );
    assert_eq!(as_strs(&log), ["none"]);
}

// ---- 私钥解码预取（key_prefetch.rs）-------------------------------------------

#[test]
fn prefetch_is_only_worthwhile_for_key_first_methods_with_a_stored_passphrase() {
    let text = encrypted_key_text(1, TEST_PASSPHRASE, 4);
    let with_passphrase = |authentication: &str| {
        connection_with(
            1,
            authentication,
            passphrase_secrets(&text, TEST_PASSPHRASE),
            json!({}),
        )
    };
    for (authentication, expected) in [
        ("private-key", true),
        ("private-key-password", true),
        // 口令 / Auto 先行、agent、none：私钥不是第一个会被尝试的方式，不预取。
        ("password", false),
        ("auto", false),
        ("agent", false),
    ] {
        let connection = with_passphrase(authentication);
        assert_eq!(
            KeyPrefetch::worthwhile(&connection),
            expected,
            "{authentication}"
        );
    }
    // 没存口令：解码近乎免费，也避免为 passphrase_command 场景白跑。
    let no_passphrase =
        connection_with(1, "private-key", json!({ "private_key": text }), json!({}));
    assert!(!KeyPrefetch::worthwhile(&no_passphrase));
}

#[tokio::test]
async fn key_decode_overlaps_the_none_probe_round_trip() {
    // 找一个「解码确实要花一会儿」的 bcrypt 轮数（debug / release 构建差别很大）。
    let mut rounds = 4u32;
    let (text, decode_ms) = loop {
        let text = encrypted_key_text(1, TEST_PASSPHRASE, rounds);
        let normalized = normalize_private_key_text(&text);
        let started = std::time::Instant::now();
        decode_secret_key(&normalized, Some(TEST_PASSPHRASE)).expect("decode");
        let took = started.elapsed().as_millis() as u64;
        if took >= 120 || rounds >= 256 {
            break (text, took);
        }
        rounds *= 2;
    };
    assert!(decode_ms >= 20, "could not build a slow-to-decode key");

    // none 的回复比解码还晚：预取让解码整个藏进这段等待里，认证需要密钥时
    // `auth_key_decode` 阶段只剩「取现成结果」。内联实现里该阶段 ≈ decode_ms。
    let policy = Policy::new(&[MethodKind::PublicKey])
        .accepting_keys(&[1])
        .with_none_delay(Duration::from_millis(decode_ms + 250));
    let (port, log, server) = spawn_server(policy).await;
    let clock = PhaseClock::start();
    let result = clock
        .scope(runtime().connect_headless(&connection_with(
            port,
            "private-key",
            passphrase_secrets(&text, TEST_PASSPHRASE),
            json!({}),
        )))
        .await;
    server.abort();
    result.expect("login");
    assert_eq!(
        as_strs(&log.lock().unwrap().clone()),
        ["none", "pk-offer:key1", "pk-sign:key1"]
    );
    let decode_phase = clock
        .snapshot()
        .into_iter()
        .find(|phase| phase.name == "auth_key_decode")
        .expect("auth_key_decode phase");
    assert!(
        decode_phase.took_ms * 3 < decode_ms,
        "decode ({decode_ms}ms) must be hidden behind the none round trip, phase took {}ms",
        decode_phase.took_ms
    );
}

#[tokio::test]
async fn aborted_prefetch_falls_back_to_the_inline_path() {
    let task = tokio::spawn(std::future::pending::<Result<PrefetchedKey, String>>());
    task.abort();
    assert!(KeyPrefetch::from_task(task).finish().await.is_none());
}

#[tokio::test]
async fn dropping_a_prefetch_cancels_its_pending_task() {
    struct SetOnDrop(Arc<std::sync::atomic::AtomicBool>);
    impl Drop for SetOnDrop {
        fn drop(&mut self) {
            self.0.store(true, std::sync::atomic::Ordering::SeqCst);
        }
    }
    let dropped = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let guard = SetOnDrop(dropped.clone());
    let prefetch = KeyPrefetch::from_task(tokio::spawn(async move {
        let _guard = guard;
        std::future::pending::<Result<PrefetchedKey, String>>().await
    }));
    tokio::task::yield_now().await;
    drop(prefetch);
    for _ in 0..100 {
        if dropped.load(std::sync::atomic::Ordering::SeqCst) {
            return;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    panic!("the prefetch task kept running after its handle was dropped");
}

#[test]
fn prefetch_degrade_switch_disables_it_entirely() {
    let text = encrypted_key_text(1, TEST_PASSPHRASE, 4);
    let connection = connection_with(
        1,
        "private-key",
        passphrase_secrets(&text, TEST_PASSPHRASE),
        json!({}),
    );
    assert!(KeyPrefetch::worthwhile(&connection));
    assert!(KeyPrefetch::start_if(&connection, false).is_none());
}
