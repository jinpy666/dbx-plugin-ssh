//! 连接耗时分解（#326「SSH 建立连接很慢」）：给「打开终端会话」的每个阶段打点，
//! 既写 `[ssh-timing]` 调试日志，也随 `ssh/session/open` 结果的 `timings` 字段
//! 返回，前端在「连接信息」弹层里展示，用户反馈慢时可直接截图定位是 DNS/TCP、
//! KEX、认证还是登录后初始化。
//!
//! 只记录阶段名与毫秒数，不含主机名、用户名、凭据等任何敏感内容。打点是
//! 纯观测：不参与任何流程判断，也不改变认证/拨号语义。
//!
//! 通过 task-local 在 dial/auth 深处取到当前会话的时钟，避免给十几个拨号函数
//! 增加参数；没有 scope 的调用方（探测、跳板、测试）打点自动空转。

use std::sync::{Arc, Mutex};
use std::time::Instant;

use serde_json::{json, Value};

tokio::task_local! {
    static CURRENT: Arc<PhaseClock>;
}

/// 一次会话打开的阶段时钟。`mark(name)` 记录「从上一个标记到现在」的区间耗时，
/// 同时保留相对起点的累计时刻，便于对照「首屏提示符出现于第几毫秒」。
#[derive(Debug)]
pub(crate) struct PhaseClock {
    started: Instant,
    inner: Mutex<ClockState>,
}

#[derive(Debug)]
struct ClockState {
    last: Instant,
    phases: Vec<Phase>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Phase {
    pub name: String,
    /// 本阶段自身耗时（ms）。
    pub took_ms: u64,
    /// 相对会话打开起点的累计时刻（ms）。
    pub at_ms: u64,
}

impl PhaseClock {
    pub(crate) fn start() -> Arc<Self> {
        let now = Instant::now();
        Arc::new(Self {
            started: now,
            inner: Mutex::new(ClockState {
                last: now,
                phases: Vec::new(),
            }),
        })
    }

    /// 记录一个阶段结束（区间 = 上一个标记 → 现在）。
    pub(crate) fn mark(&self, name: &str) {
        let now = Instant::now();
        if let Ok(mut state) = self.inner.lock() {
            let took = now.duration_since(state.last).as_millis() as u64;
            let at = now.duration_since(self.started).as_millis() as u64;
            state.last = now;
            eprintln!("[ssh-timing] {name} took={took}ms at={at}ms");
            state.phases.push(Phase {
                name: name.to_string(),
                took_ms: took,
                at_ms: at,
            });
        }
    }

    /// 记录一个「不推进区间游标」的并行阶段（例如与登录并发的 shell 探测、
    /// 首个输出到达时刻）：只给出相对起点的累计时刻。
    pub(crate) fn mark_at(&self, name: &str) {
        let at = self.started.elapsed().as_millis() as u64;
        if let Ok(mut state) = self.inner.lock() {
            eprintln!("[ssh-timing] {name} at={at}ms (parallel)");
            state.phases.push(Phase {
                name: name.to_string(),
                took_ms: 0,
                at_ms: at,
            });
        }
    }

    /// 同名阶段只记第一次（首个输出 / 首屏发布这类「第一次」事件）。
    pub(crate) fn mark_once_at(&self, name: &str) {
        let already = self
            .inner
            .lock()
            .map(|state| state.phases.iter().any(|phase| phase.name == name))
            .unwrap_or(true);
        if !already {
            self.mark_at(name);
        }
    }

    pub(crate) fn snapshot(&self) -> Vec<Phase> {
        self.inner
            .lock()
            .map(|state| state.phases.clone())
            .unwrap_or_default()
    }

    /// 协议形状：`[{name, tookMs, atMs}]`，见 docs/PROTOCOL.zh-CN.md。
    pub(crate) fn to_json(&self) -> Value {
        Value::Array(
            self.snapshot()
                .into_iter()
                .map(|phase| {
                    json!({
                        "name": phase.name,
                        "tookMs": phase.took_ms,
                        "atMs": phase.at_ms,
                    })
                })
                .collect(),
        )
    }

    /// 同 [`Self::scope`]，但取得所有权，可直接交给 `tokio::spawn`。
    pub(crate) fn scope_owned<F: std::future::Future>(
        self: Arc<Self>,
        future: F,
    ) -> impl std::future::Future<Output = F::Output> {
        CURRENT.scope(self, future)
    }

    /// 在 task-local scope 内运行 `future`，使其内部的 [`mark_current`] 命中本时钟。
    pub(crate) async fn scope<F: std::future::Future>(self: &Arc<Self>, future: F) -> F::Output {
        CURRENT.scope(Arc::clone(self), future).await
    }
}

impl super::SshRuntime {
    /// 打开终端会话。时钟经 task-local 传到 dial/auth 深处，纯观测；实际流程见
    /// `open_session_timed`（open_session.rs）。
    pub async fn open_session(
        self: &Arc<Self>,
        request: &super::SessionOpenRequest,
        operation_id: &str,
        emitter: super::PluginEmitter,
    ) -> Result<Value, String> {
        let clock = PhaseClock::start();
        clock
            .scope(self.open_session_timed(request, operation_id, emitter, clock.clone()))
            .await
    }
}

/// 给当前 scope 内的时钟打点；没有 scope 时什么都不做。
pub(crate) fn mark_current(name: &str) {
    let _ = CURRENT.try_with(|clock| clock.mark(name));
}

/// 给当前 scope 内的时钟打「仅首次」的并行时刻标记；没有 scope 时空转。
pub(crate) fn mark_once_current(name: &str) {
    let _ = CURRENT.try_with(|clock| clock.mark_once_at(name));
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn marks_accumulate_in_order_and_scope_is_isolated() {
        let clock = PhaseClock::start();
        clock
            .scope(async {
                mark_current("a");
                tokio::time::sleep(std::time::Duration::from_millis(15)).await;
                mark_current("b");
            })
            .await;
        // scope 外打点是空操作。
        mark_current("outside");
        let phases = clock.snapshot();
        assert_eq!(
            phases.iter().map(|p| p.name.as_str()).collect::<Vec<_>>(),
            ["a", "b"]
        );
        assert!(phases[1].took_ms >= 10, "{phases:?}");
        assert!(phases[1].at_ms >= phases[0].at_ms);
    }

    #[test]
    fn mark_at_does_not_advance_the_interval_cursor() {
        let clock = PhaseClock::start();
        clock.mark("first");
        clock.mark_at("parallel");
        clock.mark("second");
        let json = clock.to_json();
        let names: Vec<_> = json
            .as_array()
            .unwrap()
            .iter()
            .map(|row| row["name"].as_str().unwrap().to_string())
            .collect();
        assert_eq!(names, ["first", "parallel", "second"]);
        assert!(json[0].get("tookMs").is_some() && json[0].get("atMs").is_some());
    }
}
