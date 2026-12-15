//! 压缩下载前的远端取样（issue #366）：整文件远端 gzip 是一段零字节进度
//! 的盲阶段（5.87 GiB 实测数分钟，exec 硬上限 300s）。先让远端把文件头过
//! 一遍 gzip，按实测压缩比与耗时外推整文件是否划算、压不压得完；头部压
//! 不动或外推超时的文件直接走普通管线（有 sink、有并行车道、首片即有
//! 进度）。命令构造、输出解析与判定是纯逻辑，在这里内联单测。

use super::*;

/// 远端压缩取样的头部字节数：足够让 gzip 的耗时盖过 exec 建链与进程启动
/// 的固定开销，外推整文件耗时才有意义。
pub(super) const GZIP_SAMPLE_BYTES: u64 = 64 * 1024 * 1024;
/// 整文件远端压缩的时间预算：远端 gzip 经 exec 执行、硬上限 300s（见
/// `exec_inner`），预算留出余量——外推超出的文件压完也会撞上限。
pub(super) const GZIP_SAMPLE_BUDGET_SECS: u64 = 240;
/// 取样命令自身的 exec 上限。取样期间 start 还没返回、前端还没有任务卡，
/// 上限压在「点了没反应」可接受的范围内；超时本身另有判定
/// （[`gzip_sample_timeout_verdict`]），不会让慢远端掉回盲阶段。
pub(super) const GZIP_SAMPLE_TIMEOUT_SECS: u64 = 20;

/// 只读源文件前 [`GZIP_SAMPLE_BYTES`] 字节过一遍 gzip，输出压缩后字节数。
/// 不落任何临时件。
pub(super) fn remote_gzip_sample_command(source: &str) -> String {
    format!(
        "head -c {GZIP_SAMPLE_BYTES} {} | gzip -c | wc -c",
        crate::exec::shell_quote(source)
    )
}

/// `wc -c` 输出 → 字节数；混入其他输出（缺命令的报错、空）即取样失败。
pub(super) fn parse_gzip_sample_output(output: &str) -> Option<u64> {
    output.trim().parse().ok()
}

/// 取样判定。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum GzipSampleVerdict {
    /// 进压缩通道（整文件远端 gzip）。
    Proceed,
    /// 头部已压不动：整文件 gzip 是纯浪费，结束后的比率守卫同样会回退。
    NotWorthwhile,
    /// 按实测速度外推，整文件压不完时间预算（exec 300s 上限之内）。
    TooSlow,
}

/// `source` = 取样实际读到的字节数（文件比取样窗口小时更少），
/// `compressed` = 其 gzip 后字节数，`elapsed` = 取样耗时（含 exec 建链），
/// `size` = 整文件大小。耗时测不出来（0）不做外推：沿用原决策。
///
/// `elapsed` 含 exec 建链与进程启动的固定开销（不随文件大小放大），外推
/// 因此偏保守：高延迟链路上边界附近的可压缩文件会落到普通管线。方向是
/// 刻意选的——普通管线恒正确，损失的只是压缩收益。
pub(super) fn gzip_sample_verdict(
    source: u64,
    compressed: u64,
    elapsed: std::time::Duration,
    size: u64,
) -> GzipSampleVerdict {
    if !crate::transfer_compress::worthwhile(source, compressed) {
        return GzipSampleVerdict::NotWorthwhile;
    }
    if !elapsed.is_zero() && source != 0 {
        let projected = elapsed.as_secs_f64() * (size as f64 / source as f64);
        if projected > GZIP_SAMPLE_BUDGET_SECS as f64 {
            return GzipSampleVerdict::TooSlow;
        }
    }
    GzipSampleVerdict::Proceed
}

/// 取样撞上自己的时限：远端在时限内连文件头都没压完，速率至多「窗口 /
/// 时限」。按这个下界外推整文件耗时已经超出预算的，压完也会撞 exec 300s
/// 上限，直接走普通管线；其余不拦。
pub(super) fn gzip_sample_timeout_verdict(size: u64) -> GzipSampleVerdict {
    let projected = GZIP_SAMPLE_TIMEOUT_SECS as f64 * (size as f64 / GZIP_SAMPLE_BYTES as f64);
    if projected > GZIP_SAMPLE_BUDGET_SECS as f64 {
        GzipSampleVerdict::TooSlow
    } else {
        GzipSampleVerdict::Proceed
    }
}

impl SshRuntime {
    /// 跑一次取样，给出是否进压缩通道。取样本身失败（缺 head/wc、输出异常）
    /// 按「不拦」处理，沿用原决策；取样自身超时按
    /// [`gzip_sample_timeout_verdict`] 以时间下界外推。
    pub(super) async fn remote_gzip_sample_proceeds(
        &self,
        session_id: &str,
        remote_path: &str,
        size: u64,
    ) -> bool {
        let started = std::time::Instant::now();
        let cap = std::time::Duration::from_secs(GZIP_SAMPLE_TIMEOUT_SECS);
        let verdict = match self
            .exec(
                session_id,
                None,
                &remote_gzip_sample_command(remote_path),
                false,
                Some(GZIP_SAMPLE_TIMEOUT_SECS),
            )
            .await
        {
            Ok(outcome) => outcome
                .get("output")
                .and_then(Value::as_str)
                .and_then(parse_gzip_sample_output)
                .map(|compressed| {
                    gzip_sample_verdict(
                        GZIP_SAMPLE_BYTES.min(size),
                        compressed,
                        started.elapsed(),
                        size,
                    )
                }),
            // 整条时限耗尽才回来的失败 = 文件头都没压完；会话瞬断之类的
            // 早失败（elapsed 远小于上限）仍按不拦处理。
            Err(_) if started.elapsed() >= cap => Some(gzip_sample_timeout_verdict(size)),
            Err(_) => None,
        };
        eprintln!(
            "[sftp] compress sample {remote_path}: size={size} elapsed={:?} -> {verdict:?} (None = sample failed, not blocking)",
            started.elapsed()
        );
        !matches!(
            verdict,
            Some(GzipSampleVerdict::NotWorthwhile) | Some(GzipSampleVerdict::TooSlow)
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn gzip_sample_command_reads_a_quoted_head_only() {
        assert_eq!(
            remote_gzip_sample_command("/data/my backup's.tar"),
            "head -c 67108864 '/data/my backup'\\''s.tar' | gzip -c | wc -c"
        );
    }

    #[test]
    fn gzip_sample_output_is_parsed_strictly() {
        // BSD wc 的前导空格、尾部换行都容忍。
        assert_eq!(parse_gzip_sample_output("  12345\n"), Some(12345));
        assert_eq!(parse_gzip_sample_output("987 "), Some(987));
        // 混入其他输出（缺命令的报错、空输出）视为取样失败。
        assert_eq!(parse_gzip_sample_output(""), None);
        assert_eq!(parse_gzip_sample_output("head: not found\n0"), None);
    }

    #[test]
    fn gzip_sample_verdict_skips_heads_that_cannot_pay_off() {
        use std::time::Duration;
        let mib: u64 = 1024 * 1024;
        let gib: u64 = 1024 * mib;
        // 头部压不动：不管多快都不进盲阶段（整文件 gzip 几分钟后同样回退）。
        assert_eq!(
            gzip_sample_verdict(64 * mib, 64 * mib, Duration::from_millis(300), 6 * gib),
            GzipSampleVerdict::NotWorthwhile
        );
        // 可压缩，且按实测速度能在预算内压完：照常走压缩通道。
        assert_eq!(
            gzip_sample_verdict(64 * mib, 4 * mib, Duration::from_secs(2), gib),
            GzipSampleVerdict::Proceed
        );
        // 可压缩但外推耗时超出预算：压完也会撞 exec 300s 上限，直接走普通管线。
        assert_eq!(
            gzip_sample_verdict(64 * mib, 4 * mib, Duration::from_secs(3), 6 * gib),
            GzipSampleVerdict::TooSlow
        );
        // 预算边界：64 MiB / 2s 外推 7680 MiB 恰好 240s，仍放行；再多一字节拦截。
        assert_eq!(
            gzip_sample_verdict(64 * mib, 4 * mib, Duration::from_secs(2), 7680 * mib),
            GzipSampleVerdict::Proceed
        );
        assert_eq!(
            gzip_sample_verdict(64 * mib, 4 * mib, Duration::from_secs(2), 7680 * mib + 1),
            GzipSampleVerdict::TooSlow
        );
        // 耗时测不出来（0）不拦截：沿用原决策。
        assert_eq!(
            gzip_sample_verdict(64 * mib, 4 * mib, Duration::ZERO, 6 * gib),
            GzipSampleVerdict::Proceed
        );
    }

    #[test]
    fn gzip_sample_timeout_projects_the_worst_case() {
        let mib: u64 = 1024 * 1024;
        // 时限内文件头都没压完：速率至多「窗口 / 时限」。按 20s / 64 MiB 外推，
        // 768 MiB 恰好 240s，仍不拦；再大一点的文件压完必撞预算，直接走普通管线。
        assert_eq!(
            gzip_sample_timeout_verdict(768 * mib),
            GzipSampleVerdict::Proceed
        );
        assert_eq!(
            gzip_sample_timeout_verdict(768 * mib + 1),
            GzipSampleVerdict::TooSlow
        );
        // issue #366 的 5.87 GiB 备份包在慢远端上：不再进盲阶段。
        assert_eq!(
            gzip_sample_timeout_verdict(6_303_264_314),
            GzipSampleVerdict::TooSlow
        );
    }
}
