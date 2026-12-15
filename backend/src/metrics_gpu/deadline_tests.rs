//! Real-execution tests for the GPU collector's per-tool 2s cap and 6s soft
//! deadline. The other tests only inspect the script text; these put hanging
//! fake SMI tools on `PATH` and time the whole collector end to end.
//!
//! The script is POSIX `sh`, so the tests are unix-only. The bound has two
//! branches (`timeout -k 1 2` when available, background `sleep 2; kill -9`
//! otherwise); both are exercised here, and neither requires GNU coreutils.

use std::ffi::OsString;
use std::fs;
use std::os::unix::fs::{symlink, PermissionsExt};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::{Duration, Instant};

use crate::metrics::metrics_gpu::gpu_overview_script;

/// Hanging fake tool. `exec` makes the shell become `sleep`, so the
/// collector's `kill -9 "$pid"` reaps the sleeper itself — an orphan would
/// keep the command-substitution pipe open and defeat the timeout.
const HANG: &str = "#!/bin/sh\nexec sleep 60\n";

const VENDOR_MARKERS: [&str; 7] = [
    "MT_GPU_BEGIN",
    "HY_GPU_BEGIN",
    "CN_GPU_BEGIN",
    "MX_GPU_BEGIN",
    "IX_GPU_BEGIN",
    "BR_GPU_BEGIN",
    "EF_GPU_BEGIN",
];

/// Isolated `PATH` root; removed on drop (also when an assertion fails).
struct Sandbox {
    root: PathBuf,
}

impl Sandbox {
    fn new(tag: &str) -> Sandbox {
        let root =
            std::env::temp_dir().join(format!("dbx-gpu-deadline-{}-{tag}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(root.join("bin")).unwrap();
        Sandbox { root }
    }

    fn tool(&self, name: &str, body: &str) {
        let path = self.root.join(name);
        fs::write(&path, body).unwrap();
        fs::set_permissions(&path, fs::Permissions::from_mode(0o755)).unwrap();
    }

    fn link(&self, name: &str, target: &Path) {
        let link = self.root.join("bin").join(name);
        let _ = fs::remove_file(&link);
        symlink(target, link).unwrap();
    }

    /// Sandbox first (fake tools shadow any real ones), then the system dirs
    /// the collector itself needs (`date`, `sleep`, and `timeout` when the
    /// host has it). `/usr/local/bin` is deliberately absent so a real vendor
    /// tool can never be picked up.
    fn system_path(&self) -> OsString {
        let mut dirs = vec![self.root.clone()];
        for dir in ["/usr/bin", "/bin", "/usr/sbin", "/sbin"] {
            dirs.push(PathBuf::from(dir));
        }
        std::env::join_paths(dirs).unwrap()
    }

    /// Only the sandbox: `date` and `sleep` are linked in by hand and
    /// `timeout` is missing, which forces the background + `kill -9` branch.
    fn minimal_path(&self) -> OsString {
        self.link("date", &host_bin("date"));
        self.link("sleep", &host_bin("sleep"));
        std::env::join_paths([self.root.clone(), self.root.join("bin")]).unwrap()
    }
}

impl Drop for Sandbox {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.root);
    }
}

fn host_bin(name: &str) -> PathBuf {
    for dir in ["/bin", "/usr/bin"] {
        let candidate = Path::new(dir).join(name);
        if candidate.exists() {
            return candidate;
        }
    }
    panic!("host is missing {name}");
}

/// Runs the real collector with `PATH` = `path`, returning stdout and wall time.
fn run_collector(path: &OsString) -> (String, Duration) {
    let started = Instant::now();
    let output = Command::new("/bin/sh")
        .arg("-c")
        .arg(gpu_overview_script())
        .env("PATH", path)
        .output()
        .expect("run the GPU collector");
    let elapsed = started.elapsed();
    assert!(
        output.status.success(),
        "collector exited with {:?}: {}",
        output.status.code(),
        String::from_utf8_lossy(&output.stderr)
    );
    (
        String::from_utf8_lossy(&output.stdout).into_owned(),
        elapsed,
    )
}

fn sandbox_with_hung_mthreads(tag: &str) -> Sandbox {
    let sandbox = Sandbox::new(tag);
    // Shadow any real nvidia-smi so only the fake vendor tools are timed.
    sandbox.tool("nvidia-smi", "#!/bin/sh\nexit 0\n");
    sandbox.tool("mthreads-gmi", HANG);
    sandbox
}

/// One hung tool must cost at most its 2s cap, the section must still close,
/// and every later vendor (here the last one, `efsmi`) must still run. The
/// bound is deliberately loose (15s, far below the fake tool's 60s hang):
/// a real regression hangs for the full 60s, while a loaded CI runner can
/// stretch the 2s timeout/fallback slightly.
///
/// Pin `date +%s` in the sandbox so scheduling jitter on the first hung tool
/// cannot cross the collector's 6s soft-deadline and skip `efsmi`; this test
/// is about the per-tool 2s cap and section continuation, not the deadline.
fn assert_single_hang_is_bounded(path: &OsString, sandbox: &Sandbox) {
    sandbox.tool("date", "#!/bin/sh\necho 1700000000\n");
    sandbox.tool("efsmi", "#!/bin/sh\necho ef-smi-ok\n");
    let (output, elapsed) = run_collector(path);
    assert!(elapsed < Duration::from_secs(15), "took {elapsed:?}");
    for marker in ["MT_GPU_BEGIN", "MT_GPU_END", "EF_GPU_BEGIN", "EF_GPU_END"] {
        assert!(output.contains(marker), "missing {marker}: {output}");
    }
    assert!(output.contains("ef-smi-ok"), "{output}");
}

#[test]
fn single_hung_tool_keeps_the_collector_bounded() {
    let sandbox = sandbox_with_hung_mthreads("single");
    assert_single_hang_is_bounded(&sandbox.system_path(), &sandbox);
}

#[test]
fn single_hung_tool_is_bounded_without_the_timeout_command() {
    let sandbox = sandbox_with_hung_mthreads("single-fallback");
    assert_single_hang_is_bounded(&sandbox.minimal_path(), &sandbox);
}

/// Seven hung tools hit the 6s soft deadline: only the first few sections are
/// attempted and the run stays under the 10s outer exec cap.
#[test]
#[ignore = "slow: ~7s, run explicitly"]
fn slow_tools_stop_at_the_six_second_soft_deadline() {
    let sandbox = Sandbox::new("multi");
    sandbox.tool("nvidia-smi", "#!/bin/sh\nexit 0\n");
    for tool in [
        "mthreads-gmi",
        "hy-smi",
        "cnmon",
        "mx-smi",
        "ixsmi",
        "brsmi",
        "efsmi",
    ] {
        sandbox.tool(tool, HANG);
    }
    let (output, elapsed) = run_collector(&sandbox.system_path());
    assert!(elapsed < Duration::from_millis(9_500), "took {elapsed:?}");
    let attempted = VENDOR_MARKERS
        .iter()
        .filter(|marker| output.contains(**marker))
        .count();
    assert!(
        (1..=4).contains(&attempted),
        "attempted {attempted} vendor sections: {output}"
    );
    // The deadline skipped the tail of the list instead of running it.
    assert!(!output.contains("EF_GPU_BEGIN"), "{output}");
    assert!(output.contains("MT_GPU_END"), "{output}");
}
