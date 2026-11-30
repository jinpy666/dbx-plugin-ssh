//! 跨主机互传任务注册表 + 并发闸门（`sftp/relay/*`）。
//!
//! 与 `transfer_registry` 分开：relay 任务有两个连接端点、进度是整任务而不是
//! 单会话，硬塞进上传/下载注册表会让按 sessionId 过滤的列表语义变形。纯内存，
//! sidecar 重启即清空；持久化历史走 `transfer_history`。

use std::collections::HashMap;
use std::sync::atomic::AtomicBool;
use std::sync::{Arc, Mutex};

use serde_json::{json, Value};
use tokio::sync::{OwnedSemaphorePermit, Semaphore};

use crate::host_transfer::RelayStatus;

/// 同时在跑的 relay 任务上限（与设计一致）。
pub const MAX_RELAY_TASKS: usize = 4;
/// 注册表保留的已结束任务条数（活动任务不计入）。
const KEEP_FINISHED: usize = 20;

pub(super) struct RelayTaskHandle {
    row: Arc<Mutex<Value>>,
    cancel: Arc<AtomicBool>,
}

/// relay 任务注册表 + 并发闸门。纯内存，sidecar 重启即清空。
pub struct RelayRegistry {
    tasks: Mutex<HashMap<String, RelayTaskHandle>>,
    slots: Arc<Semaphore>,
}

impl Default for RelayRegistry {
    fn default() -> Self {
        Self::new(MAX_RELAY_TASKS)
    }
}

/// Drops the oldest finished handles beyond `KEEP_FINISHED`. Callers must hold
/// the `tasks` lock; `startedAt` is the tie-breaker, so pruning matches the
/// order `list()` exposes.
fn prune_finished(tasks: &mut HashMap<String, RelayTaskHandle>) {
    let mut finished: Vec<(u64, String)> = tasks
        .iter()
        .filter_map(|(task_id, handle)| {
            let row = handle.row.lock().ok()?;
            let status = row.get("status").and_then(Value::as_str)?;
            if !RelayStatus::parse(status)?.is_terminal() {
                return None;
            }
            Some((
                row.get("startedAt").and_then(Value::as_u64).unwrap_or(0),
                task_id.clone(),
            ))
        })
        .collect();
    let excess = finished.len().saturating_sub(KEEP_FINISHED);
    if excess == 0 {
        return;
    }
    finished.sort_by_key(|(started_at, _)| *started_at);
    for (_, task_id) in finished.into_iter().take(excess) {
        tasks.remove(&task_id);
    }
}

impl RelayRegistry {
    pub fn new(limit: usize) -> Self {
        Self {
            tasks: Mutex::new(HashMap::new()),
            slots: Arc::new(Semaphore::new(limit.max(1))),
        }
    }

    pub(super) fn try_acquire(&self) -> Option<OwnedSemaphorePermit> {
        self.slots.clone().try_acquire_owned().ok()
    }

    pub(super) fn insert(&self, task_id: &str, row: Value, cancel: Arc<AtomicBool>) {
        if let Ok(mut tasks) = self.tasks.lock() {
            tasks.insert(
                task_id.to_string(),
                RelayTaskHandle {
                    row: Arc::new(Mutex::new(row)),
                    cancel,
                },
            );
            prune_finished(&mut tasks);
        }
    }

    pub(super) fn row(&self, task_id: &str) -> Option<Arc<Mutex<Value>>> {
        self.tasks
            .lock()
            .ok()
            .and_then(|tasks| tasks.get(task_id).map(|handle| Arc::clone(&handle.row)))
    }

    pub(super) fn update(&self, task_id: &str, patch: Value) {
        let Some(row) = self.row(task_id) else { return };
        {
            let mut row = match row.lock() {
                Ok(row) => row,
                Err(_) => return,
            };
            if let (Some(target), Some(patch)) = (row.as_object_mut(), patch.as_object()) {
                for (key, value) in patch {
                    target.insert(key.clone(), value.clone());
                }
            }
        }
        // 终态迁移后再驱逐，避免长驻 sidecar 无限累积历史行。必须先释放
        // 行锁再拿 tasks 锁，保持与 `list` 一致的 tasks→row 锁序。
        self.prune();
    }

    fn prune(&self) {
        if let Ok(mut tasks) = self.tasks.lock() {
            prune_finished(&mut tasks);
        }
    }

    pub(super) fn cancel_flag(&self, task_id: &str) -> Option<Arc<AtomicBool>> {
        self.tasks
            .lock()
            .ok()
            .and_then(|tasks| tasks.get(task_id).map(|handle| Arc::clone(&handle.cancel)))
    }

    pub(super) fn status_of(&self, task_id: &str) -> Option<String> {
        self.row(task_id).and_then(|row| {
            row.lock().ok().and_then(|row| {
                row.get("status")
                    .and_then(Value::as_str)
                    .map(str::to_string)
            })
        })
    }

    /// 活动任务 + 最近 `KEEP_FINISHED` 条已结束任务，新→旧。
    pub fn list(&self) -> Value {
        let mut rows = self
            .tasks
            .lock()
            .map(|tasks| {
                tasks
                    .values()
                    .filter_map(|handle| handle.row.lock().ok().map(|row| row.clone()))
                    .collect::<Vec<_>>()
            })
            .unwrap_or_default();
        rows.sort_by_key(|row| {
            std::cmp::Reverse(row.get("startedAt").and_then(Value::as_u64).unwrap_or(0))
        });
        let mut finished = 0usize;
        rows.retain(|row| {
            let terminal = row
                .get("status")
                .and_then(Value::as_str)
                .and_then(RelayStatus::parse)
                .map(RelayStatus::is_terminal)
                .unwrap_or(false);
            if terminal {
                finished += 1;
                finished <= KEEP_FINISHED
            } else {
                true
            }
        });
        json!({ "tasks": rows })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn list_keeps_active_rows_and_caps_finished_rows() {
        let registry = RelayRegistry::new(4);
        registry.insert(
            "active",
            json!({"taskId": "active", "status": "running", "startedAt": 99}),
            Arc::new(AtomicBool::new(false)),
        );
        for index in 0..(KEEP_FINISHED + 5) {
            registry.insert(
                &format!("done-{index}"),
                json!({"taskId": format!("done-{index}"), "status": "completed", "startedAt": index as u64}),
                Arc::new(AtomicBool::new(false)),
            );
        }
        let listed = registry.list();
        let tasks = listed["tasks"].as_array().unwrap();
        assert!(tasks.iter().any(|task| task["taskId"] == "active"));
        assert_eq!(
            tasks
                .iter()
                .filter(|task| task["status"] == "completed")
                .count(),
            KEEP_FINISHED
        );
        // The map itself is bounded too, not just the response: 1 active + 20 finished.
        assert_eq!(
            registry.tasks.lock().unwrap().len(),
            KEEP_FINISHED + 1,
            "finished handles beyond the cap must be evicted"
        );
    }

    #[test]
    fn cancel_and_status_are_registry_backed() {
        let registry = RelayRegistry::new(1);
        registry.insert(
            "t",
            json!({"taskId": "t", "status": "running", "startedAt": 1}),
            Arc::new(AtomicBool::new(false)),
        );
        let flag = registry.cancel_flag("t").unwrap();
        flag.store(true, std::sync::atomic::Ordering::Release);
        assert!(flag.load(std::sync::atomic::Ordering::Acquire));
        assert_eq!(registry.status_of("t").as_deref(), Some("running"));
        assert!(registry.cancel_flag("missing").is_none());
    }
}
