//! 超大目录列表的响应分页缓存（issue #365）。
//!
//! 宿主与 sidecar 的 JSON 帧硬上限均为 8 MiB；50,000 条真实路径序列化即可达到
//! 10–15 MiB。常规目录（序列化估算 ≤ [`LIST_PAGE_TARGET_BYTES`]，即 4 MiB）直接
//! 原样单帧返回 `{ entries }`，零额外字段与往返；仅当目录超过单页预算时，切出
//! 首页并缓存剩余条目快照，随响应附带 `listingId`、`nextOffset`、`totalCount`，
//! 调用方以同方法、同作用域路径、同会话（或同连接）传 `{ listingId, offset }`
//! 纯内存切片续取，末页取完后立即释放快照。

use std::collections::HashMap;
use std::sync::Mutex;
use std::time::{Duration, Instant};

use serde_json::{json, Value};
use uuid::Uuid;

use crate::model::SftpEntry;

/// 单页目标 JSON 字节预算（4 MiB，距 8 MiB 帧硬上限保留 2 倍安全余量）。
pub const LIST_PAGE_TARGET_BYTES: usize = 4 * 1024 * 1024;
/// 进程内最多同时保留的超大目录快照份数：主面板、侧栏、Monitor 源/目标、中继
/// 遍历与第二个工作台可能同时在分页，份数上限只在超出时才按 LRU 淘汰。
const MAX_CACHED_LISTINGS: usize = 16;
/// 全部快照合计保留的条目上限（约 150 MiB 量级的结构体内存）。
const MAX_CACHED_ENTRIES: usize = 500_000;
/// 未续取快照的自动过期时间。
const LISTING_TTL: Duration = Duration::from_secs(60);

struct CachedListing {
    session_id: String,
    /// 首页请求改用 `connectionId` 时的连接归属：Monitor 面板逐页只带连接，
    /// 会话在两页之间重连不应打断分页。
    connection_id: Option<String>,
    method: &'static str,
    path: String,
    /// 快照仅保留尚未下发的后缀（从 `base_offset` 起），首页内存发出后即释放。
    base_offset: usize,
    total_count: usize,
    remaining: Vec<SftpEntry>,
    last_used: Instant,
}

/// 进程级目录分页快照表，由 `sftp/list`、`sudo/listDir` 与 `filesystem/list` 共用。
pub struct ListingPageCache {
    page_target_bytes: usize,
    ttl: Duration,
    max_listings: usize,
    max_entries: usize,
    entries: Mutex<HashMap<String, CachedListing>>,
}

impl Default for ListingPageCache {
    fn default() -> Self {
        Self::new()
    }
}

impl ListingPageCache {
    pub fn new() -> Self {
        Self::with_limits(LIST_PAGE_TARGET_BYTES, LISTING_TTL)
    }

    pub fn with_limits(page_target_bytes: usize, ttl: Duration) -> Self {
        Self {
            page_target_bytes: page_target_bytes.max(1024),
            ttl,
            max_listings: MAX_CACHED_LISTINGS,
            max_entries: MAX_CACHED_ENTRIES,
            entries: Mutex::new(HashMap::new()),
        }
    }

    /// `sftp/list` 首页：归属会话或 `connectionId`，作用域 `path`。
    pub fn sftp_list(&self, session_id: &str, params: &Value, entries: Vec<SftpEntry>) -> Value {
        self.respond("sftp/list", session_id, params, entries)
    }

    /// `sudo/listDir` 首页：归属会话，作用域 `path`。
    pub fn sudo_list(&self, session_id: &str, params: &Value, entries: Vec<SftpEntry>) -> Value {
        self.respond("sudo/listDir", session_id, params, entries)
    }

    /// 宿主 `filesystem/list` 首页：归属会话或 `connectionId`，作用域 `uri`。
    pub fn fs_list(&self, session_id: &str, params: &Value, entries: Vec<SftpEntry>) -> Value {
        self.respond("filesystem/list", session_id, params, entries)
    }

    /// 将完整条目表包装为单帧响应或分页首页响应。归属与作用域取自首页请求：
    /// `session_id` 是实际执行列举的会话，`connectionId`（若有）、方法与路径
    /// （`path` / 宿主的 `uri`）一并记入快照供续页校验。
    fn respond(
        &self,
        method: &'static str,
        session_id: &str,
        params: &Value,
        mut entries: Vec<SftpEntry>,
    ) -> Value {
        let first_end = page_slice_end(&entries, 0, self.page_target_bytes);
        if first_end >= entries.len() {
            return json!({ "entries": entries });
        }
        let total_count = entries.len();
        let remaining = entries.split_off(first_end);
        let listing_id = Uuid::new_v4().to_string();
        let now = Instant::now();
        {
            let mut map = self
                .entries
                .lock()
                .unwrap_or_else(|poison| poison.into_inner());
            self.prune_locked(&mut map, now);
            map.insert(
                listing_id.clone(),
                CachedListing {
                    session_id: session_id.to_string(),
                    connection_id: optional_param(params, "connectionId").map(str::to_string),
                    method,
                    path: request_path(params).unwrap_or_default().to_string(),
                    base_offset: first_end,
                    total_count,
                    remaining,
                    last_used: now,
                },
            );
            self.evict_locked(&mut map);
        }
        json!({
            "entries": entries,
            "listingId": listing_id,
            "nextOffset": first_end,
            "totalCount": total_count,
        })
    }

    /// 检查请求是否携带 `listingId` 续页参数：有则直接从快照切片返回（纯内存，
    /// 不需要存活会话），无则返回 `None`。必须先于会话解析调用：按 `connectionId`
    /// 逐页请求时，两页之间会话重连不应把续页解析到另一个会话上。
    pub fn try_page_request(
        &self,
        method: &'static str,
        params: &Value,
    ) -> Option<Result<Value, String>> {
        let listing_id = optional_param(params, "listingId")?;
        let offset = params.get("offset").and_then(Value::as_u64).unwrap_or(0) as usize;
        Some(self.next_page(
            method,
            optional_param(params, "sessionId"),
            optional_param(params, "connectionId"),
            request_path(params),
            listing_id,
            offset,
        ))
    }

    /// 读取分页快照的后续一页；末页取完后立即从缓存摘除释放内存。
    fn next_page(
        &self,
        method: &'static str,
        session_id: Option<&str>,
        connection_id: Option<&str>,
        path: Option<&str>,
        listing_id: &str,
        offset: usize,
    ) -> Result<Value, String> {
        let now = Instant::now();
        let mut map = self
            .entries
            .lock()
            .unwrap_or_else(|poison| poison.into_inner());
        self.prune_locked(&mut map, now);
        let Some(cached) = map.get_mut(listing_id) else {
            return Err("Directory listing page expired; please refresh".to_string());
        };
        if cached.method != method {
            return Err("Directory listing belongs to another method".to_string());
        }
        if !cached.path.is_empty() && path.is_some_and(|requested| requested != cached.path) {
            return Err("Directory listing was started for another path".to_string());
        }
        let same_session = session_id.is_some_and(|id| id == cached.session_id);
        let same_connection =
            connection_id.is_some_and(|id| Some(id) == cached.connection_id.as_deref());
        if !same_session && !same_connection {
            return Err("Directory listing belongs to another session".to_string());
        }
        // 续页必须接着上一页的 `nextOffset`：快照只保留未下发后缀，跳读或重读都无从切片。
        if offset != cached.base_offset {
            return Err(format!(
                "Directory listing offset {offset} does not continue the listing at {}",
                cached.base_offset
            ));
        }
        let local_end = page_slice_end(&cached.remaining, 0, self.page_target_bytes);
        let next_offset = cached.base_offset + local_end;
        let total_count = cached.total_count;
        let is_last = next_offset >= total_count;
        let page = if is_last {
            map.remove(listing_id)
                .expect("listing just verified present")
                .remaining
        } else {
            cached.last_used = now;
            // 已下发的前缀立即释放：快照只留未下发的后缀，内存随翻页递减。
            cached.base_offset = next_offset;
            cached.remaining.drain(..local_end).collect()
        };
        if is_last {
            Ok(json!({
                "entries": page,
                "totalCount": total_count,
            }))
        } else {
            Ok(json!({
                "entries": page,
                "listingId": listing_id,
                "nextOffset": next_offset,
                "totalCount": total_count,
            }))
        }
    }

    fn prune_locked(&self, map: &mut HashMap<String, CachedListing>, now: Instant) {
        map.retain(|_, item| now.duration_since(item.last_used) < self.ttl);
    }

    /// 超出份数或合计条目预算时按 LRU 淘汰；至少保留一份（单目录超预算时不自逐）。
    fn evict_locked(&self, map: &mut HashMap<String, CachedListing>) {
        while map.len() > 1 {
            let held_entries: usize = map.values().map(|item| item.remaining.len()).sum();
            if map.len() <= self.max_listings && held_entries <= self.max_entries {
                break;
            }
            let oldest = map
                .iter()
                .min_by_key(|(_, item)| item.last_used)
                .map(|(key, _)| key.clone());
            match oldest {
                Some(key) => {
                    map.remove(&key);
                }
                None => break,
            }
        }
    }
}

fn optional_param<'a>(params: &'a Value, key: &str) -> Option<&'a str> {
    params
        .get(key)
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty())
}

/// 续页作用域键：`sftp/list`、`sudo/listDir` 用 `path`，宿主 `filesystem/list` 用 `uri`。
fn request_path(params: &Value) -> Option<&str> {
    optional_param(params, "path").or_else(|| optional_param(params, "uri"))
}

/// `serde_json` 转义后的字符串字节数（不含两侧引号）：`"` `\` 与 `\b\f\n\r\t`
/// 记 2 字节，其余 C0 控制字符按 `\u00XX` 记 6 字节，其他字符按 UTF-8 原长。
fn json_escaped_len(text: &str) -> usize {
    text.chars()
        .map(|ch| match ch {
            '"' | '\\' | '\u{08}' | '\u{0c}' | '\n' | '\r' | '\t' => 2,
            ch if (ch as u32) < 0x20 => 6,
            ch => ch.len_utf8(),
        })
        .sum()
}

/// 估算单条 `SftpEntry` 序列化后的 JSON 字节数（含字段名与数组逗号）。字符串按
/// 转义后长度精确计数——SFTP 文件名允许 C0 控制字符，每个在 JSON 里占 6 字节，
/// 按原始长度估算会让单页冲破 8 MiB 帧上限；固定开销 200 覆盖全字段最坏情况
/// （约 174 字节）。
pub fn estimate_entry_json_bytes(entry: &SftpEntry) -> usize {
    let mut bytes = 200
        + json_escaped_len(&entry.name)
        + json_escaped_len(&entry.uri)
        + json_escaped_len(entry.kind);
    for text in [
        &entry.permissions,
        &entry.content_type,
        &entry.owner,
        &entry.group,
    ]
    .into_iter()
    .flatten()
    {
        bytes += json_escaped_len(text) + 2;
    }
    if let Some(target) = entry.target_kind {
        bytes += json_escaped_len(target) + 2;
    }
    bytes
}

/// 从 `start` 起切出估算总字节不超过 `budget` 的结束下标；每页至少推进 1 条。
fn page_slice_end(entries: &[SftpEntry], start: usize, budget: usize) -> usize {
    if start >= entries.len() {
        return entries.len();
    }
    let mut used = 0_usize;
    let mut idx = start;
    while idx < entries.len() {
        let est = estimate_entry_json_bytes(&entries[idx]);
        if idx > start && used.saturating_add(est) > budget {
            break;
        }
        used = used.saturating_add(est);
        idx += 1;
    }
    idx
}

#[cfg(test)]
mod tests;
