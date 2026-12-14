//! 分页缓存的回归用例（issue #365，含评审补测：转义估算、归属/作用域绑定、
//! LRU 预算）。

use super::*;

const DIR: &str = "/var/log/app/production";

fn sample_entry(idx: usize) -> SftpEntry {
    let name = format!("order-service-worker-20261214-{idx:05}.log");
    SftpEntry {
        uri: format!("sftp:{DIR}/{name}"),
        name,
        kind: "file",
        size: Some(4096),
        modified_at: Some(1_700_000_000),
        permissions: Some("0644".to_string()),
        content_type: Some("text/plain".to_string()),
        owner: None,
        group: None,
        lossy: false,
        target_kind: None,
    }
}

fn first_page(cache: &ListingPageCache, params: Value, entries: Vec<SftpEntry>) -> Value {
    cache.respond("sftp/list", "s1", &params, entries)
}

fn page(cache: &ListingPageCache, params: Value) -> Result<Value, String> {
    cache
        .try_page_request("sftp/list", &params)
        .expect("params carry a listingId")
}

fn drain(cache: &ListingPageCache, first: Value, session: &str) -> (Vec<Value>, usize) {
    let mut all = first["entries"].as_array().unwrap().clone();
    let listing_id = first["listingId"].as_str().unwrap().to_string();
    let mut next = first["nextOffset"].as_u64().unwrap();
    let mut pages = 1;
    while let Ok(result) = page(
        cache,
        json!({ "sessionId": session, "path": DIR, "listingId": listing_id, "offset": next }),
    ) {
        pages += 1;
        let entries = result["entries"].as_array().unwrap().clone();
        match result.get("nextOffset").and_then(Value::as_u64) {
            Some(offset) => next = offset,
            None => {
                all.extend(entries);
                break;
            }
        }
        all.extend(entries);
    }
    (all, pages)
}

#[test]
fn small_listing_returns_single_frame_without_pagination_fields() {
    let cache = ListingPageCache::new();
    let response = first_page(
        &cache,
        json!({ "path": DIR }),
        (0..50).map(sample_entry).collect(),
    );
    assert_eq!(response["entries"].as_array().unwrap().len(), 50);
    assert!(response.get("listingId").is_none());
    assert!(response.get("nextOffset").is_none());
}

#[test]
fn large_listing_paginates_under_budget_and_cleans_up_on_last_page() {
    // 用小页预算验证多页切分与收尾释放。
    let cache = ListingPageCache::with_limits(8 * 1024, Duration::from_secs(60));
    let total = 120;
    let first = first_page(
        &cache,
        json!({ "path": DIR }),
        (0..total).map(sample_entry).collect(),
    );
    assert_eq!(first["totalCount"].as_u64(), Some(total as u64));
    let (collected, pages) = drain(&cache, first, "s1");

    assert!(pages >= 3, "expected multiple pages, got {pages}");
    assert_eq!(collected.len(), total);
    assert_eq!(collected[0]["name"], sample_entry(0).name);
    assert_eq!(collected[total - 1]["name"], sample_entry(total - 1).name);
}

#[test]
fn next_page_rejects_other_session_and_50k_stays_under_8mib_per_page() {
    let cache = ListingPageCache::new();
    let first = first_page(
        &cache,
        json!({ "path": DIR }),
        (0..50_000).map(sample_entry).collect(),
    );
    let listing_id = first["listingId"].as_str().unwrap().to_string();
    let next = first["nextOffset"].as_u64().unwrap();
    assert!(cache
        .next_page(
            "sftp/list",
            Some("other-session"),
            None,
            None,
            &listing_id,
            next as usize
        )
        .is_err());
    assert!(serde_json::to_vec(&first).unwrap().len() < 8 * 1024 * 1024);

    let mut count = first["entries"].as_array().unwrap().len();
    let mut current = first;
    while let Some(offset) = current.get("nextOffset").and_then(Value::as_u64) {
        current = page(
            &cache,
            json!({ "sessionId": "s1", "listingId": listing_id, "offset": offset }),
        )
        .unwrap();
        assert!(serde_json::to_vec(&current).unwrap().len() < 8 * 1024 * 1024);
        count += current["entries"].as_array().unwrap().len();
    }
    assert_eq!(count, 50_000);
    // 末页取完后快照已摘除，不可再次读取。
    assert!(page(
        &cache,
        json!({ "sessionId": "s1", "listingId": listing_id, "offset": 0 })
    )
    .is_err());
}

#[test]
fn continuation_is_bound_to_method_path_and_previous_next_offset() {
    let cache = ListingPageCache::with_limits(8 * 1024, Duration::from_secs(60));
    let first = first_page(
        &cache,
        json!({ "path": DIR }),
        (0..120).map(sample_entry).collect(),
    );
    let id = first["listingId"].as_str().unwrap().to_string();
    let next = first["nextOffset"].as_u64().unwrap();
    let base = json!({ "sessionId": "s1", "path": DIR, "listingId": id, "offset": next });

    let wrong = |patch: Value| {
        let mut params = base.clone();
        for (key, value) in patch.as_object().unwrap() {
            params[key] = value.clone();
        }
        params
    };
    assert!(cache
        .try_page_request("sudo/listDir", &base)
        .unwrap()
        .unwrap_err()
        .contains("another method"));
    assert!(page(&cache, wrong(json!({ "path": "/etc" })))
        .unwrap_err()
        .contains("another path"));
    assert!(page(&cache, wrong(json!({ "offset": 0 })))
        .unwrap_err()
        .contains("does not continue"));
    assert!(page(&cache, wrong(json!({ "offset": next + 1 })))
        .unwrap_err()
        .contains("does not continue"));
    assert!(page(&cache, wrong(json!({ "sessionId": "" })))
        .unwrap_err()
        .contains("another session"));
    // 不带路径的续页允许（路径只在校验双方都有时比较），其余校验通过即放行。
    assert!(page(&cache, wrong(json!({ "path": "" }))).is_ok());
}

#[test]
fn connection_owned_pages_survive_session_replacement() {
    // Monitor 面板逐页只带 connectionId：首页来自会话 A，A 断开后同连接重连为 B，
    // 续页仍应命中内存快照，而不是按新会话拒绝。
    let cache = ListingPageCache::with_limits(8 * 1024, Duration::from_secs(60));
    let first = cache.respond(
        "sftp/list",
        "session-a",
        &json!({ "connectionId": "c1", "path": DIR }),
        (0..120).map(sample_entry).collect(),
    );
    let next = first["nextOffset"].as_u64().unwrap();
    let id = first["listingId"].as_str().unwrap().to_string();
    let continued = cache
        .try_page_request(
            "sftp/list",
            &json!({ "connectionId": "c1", "path": DIR, "listingId": id, "offset": next }),
        )
        .unwrap()
        .unwrap();
    assert_eq!(continued["totalCount"].as_u64(), Some(120));
    let next2 = continued["nextOffset"].as_u64().unwrap();
    assert!(cache
        .try_page_request(
            "sftp/list",
            &json!({ "connectionId": "c2", "path": DIR, "listingId": id, "offset": next })
        )
        .unwrap()
        .unwrap_err()
        .contains("another session"));
    // 原会话 A 仍可续；陌生会话 B 不行。
    assert!(cache
        .next_page(
            "sftp/list",
            Some("session-a"),
            None,
            None,
            &id,
            next2 as usize
        )
        .is_ok());
    assert!(cache
        .next_page(
            "sftp/list",
            Some("session-b"),
            None,
            None,
            &id,
            next2 as usize
        )
        .is_err());
}

fn nasty_entry(idx: usize, name: String) -> SftpEntry {
    SftpEntry {
        name: name.clone(),
        uri: format!("sftp:{DIR}/{name}"),
        ..sample_entry(idx)
    }
}

#[test]
fn control_character_names_keep_every_page_under_the_frame_limit() {
    // U+0001 在 JSON 里是 6 字节的 `\u0001`：按原始长度估算会把单页撑到约 3 倍预算。
    let budget = 64 * 1024;
    let cache = ListingPageCache::with_limits(budget, Duration::from_secs(60));
    let nasty = "\u{1}".repeat(255);
    let entries: Vec<SftpEntry> = (0..2_000)
        .map(|idx| nasty_entry(idx, format!("{nasty}-{idx:04}")))
        .collect();
    let mut current = first_page(&cache, json!({ "path": DIR }), entries.clone());
    let mut count = 0_usize;
    loop {
        let bytes = serde_json::to_vec(&current).unwrap().len();
        // 页预算之外只允许分页信封（listingId/nextOffset/totalCount）的固定开销。
        assert!(bytes <= budget + 256, "page is {bytes} bytes");
        count += current["entries"].as_array().unwrap().len();
        match current.get("nextOffset").and_then(Value::as_u64) {
            Some(offset) => {
                current = page(&cache, json!({ "sessionId": "s1", "listingId": current["listingId"], "offset": offset })).unwrap();
            }
            None => break,
        }
    }
    assert_eq!(count, 2_000);
    assert!(
        estimate_entry_json_bytes(&entries[0]) >= serde_json::to_vec(&entries[0]).unwrap().len()
    );
}

#[test]
fn estimate_never_undercounts_real_serialization() {
    let full = SftpEntry {
        owner: Some("svc\\\"ops\n\t".to_string()),
        group: Some("\u{7f}\u{1f}".to_string()),
        target_kind: Some("directory"),
        lossy: true,
        ..sample_entry(1)
    };
    let samples = [
        sample_entry(0),
        full,
        nasty_entry(2, "quote\"backslash\\slash".to_string()),
        nasty_entry(3, "多字节-文件-名-🎬-U+FFFD-\u{fffd}".to_string()),
        nasty_entry(4, "x".repeat(255)),
        nasty_entry(5, String::new()),
    ];
    for entry in &samples {
        let actual = serde_json::to_vec(entry).unwrap().len();
        // 估算至少要比实际序列化多 1 字节（数组元素之间的逗号）。
        assert!(
            estimate_entry_json_bytes(entry) > actual,
            "{}: estimate {} < actual {actual}",
            entry.name,
            estimate_entry_json_bytes(entry)
        );
    }
}

#[test]
fn evicts_least_recently_used_only_over_budget() {
    let mut cache = ListingPageCache::with_limits(8 * 1024, Duration::from_secs(60));
    cache.max_listings = 2;
    let entries = |path: &str| {
        first_page(
            &cache,
            json!({ "path": path }),
            (0..120).map(sample_entry).collect(),
        )
    };
    let a = entries("/a");
    let b = entries("/b");
    let continue_at = |first: &Value| {
        page(
            &cache,
            json!({ "sessionId": "s1", "listingId": first["listingId"], "offset": first["nextOffset"] }),
        )
    };
    // 份数未超预算：两份快照都在，逐页续取互不影响。
    assert!(continue_at(&a).is_ok());
    let b_latest = continue_at(&b).unwrap();
    entries("/c");
    // 超出 2 份：最久未用的 a 被淘汰，b（刚续取过）仍在。
    assert!(continue_at(&a).unwrap_err().contains("expired"));
    assert!(continue_at(&b_latest).is_ok());

    // 合计条目预算：只留最近续取的一份。
    let mut cache = ListingPageCache::with_limits(8 * 1024, Duration::from_secs(60));
    cache.max_listings = 8;
    cache.max_entries = 150;
    let d = first_page(
        &cache,
        json!({ "path": "/d" }),
        (0..120).map(sample_entry).collect(),
    );
    let e = first_page(
        &cache,
        json!({ "path": "/e" }),
        (0..120).map(sample_entry).collect(),
    );
    let next_of = |first: &Value| {
        page(
            &cache,
            json!({ "sessionId": "s1", "listingId": first["listingId"], "offset": first["nextOffset"] }),
        )
    };
    assert!(next_of(&d).unwrap_err().contains("expired"));
    assert!(next_of(&e).is_ok());
}
