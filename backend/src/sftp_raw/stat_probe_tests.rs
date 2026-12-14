//! `stat_many` 对损坏 ATTRS 回包的容错（issue #365 评审）：帧已完整读出时流
//! 仍然同步，不得因提前返回而把同批其余回包留在通道里——会话级缓存的裸包
//! 客户端一旦留下未读回包，下一次列表的 `OPENDIR` 就会读到旧 STAT 而失步。

use super::{test_support, RawSftp, FXP_INIT, FXP_STAT, FXP_VERSION};
use tokio::io::{AsyncReadExt as _, AsyncWriteExt as _};

/// 桩服务器：INIT 回 VERSION；前 3 个 STAT 中第二个回被截断的 ATTRS（flags
/// 声明了 size/permissions 却没有数据字节），其余回正常 ATTRS；之后的 STAT
/// （同一客户端上的单次 `stat`）照常应答，证明流没有错位。
async fn truncated_attrs_server(mut stream: tokio::io::DuplexStream) {
    let mut header = [0_u8; 4];
    let mut stats = 0_u32;
    while stream.read_exact(&mut header).await.is_ok() {
        let mut payload = vec![0_u8; u32::from_be_bytes(header) as usize];
        if stream.read_exact(&mut payload).await.is_err() {
            break;
        }
        let packet = if payload[0] == FXP_INIT {
            let mut body = vec![FXP_VERSION];
            body.extend_from_slice(&3_u32.to_be_bytes());
            body
        } else {
            assert_eq!(payload[0], FXP_STAT);
            stats += 1;
            let mut body = test_support::attrs_body_full(0, 0o100644, None, None);
            body[1..5].copy_from_slice(&payload[1..5]);
            if stats == 2 {
                body.truncate(9);
            }
            body
        };
        let mut framed = (packet.len() as u32).to_be_bytes().to_vec();
        framed.extend_from_slice(&packet);
        stream.write_all(&framed).await.unwrap();
        stream.flush().await.unwrap();
    }
}

#[tokio::test]
async fn stat_many_treats_a_malformed_attrs_body_as_unknown_and_stays_in_sync() {
    let (client_side, server_side) = tokio::io::duplex(4096);
    tokio::spawn(truncated_attrs_server(server_side));
    let mut client = RawSftp::init(client_side).await.unwrap();
    let results = client
        .stat_many(&[b"/l0".to_vec(), b"/odd".to_vec(), b"/l2".to_vec()])
        .await
        .unwrap();
    assert_eq!(results.len(), 3);
    assert_eq!(results[0].as_ref().unwrap().permissions, Some(0o100644));
    assert_eq!(
        results[1], None,
        "a truncated ATTRS body is an unknown target"
    );
    assert_eq!(results[2].as_ref().unwrap().permissions, Some(0o100644));
    assert!(!client.poisoned, "every reply frame was consumed");

    // 同一连接上的下一次请求拿到的必须是自己那条回包，而不是批里遗留的旧 STAT。
    let follow_up = client.stat(b"/again").await.unwrap();
    assert_eq!(follow_up.permissions, Some(0o100644));
    assert!(!client.poisoned);
}
