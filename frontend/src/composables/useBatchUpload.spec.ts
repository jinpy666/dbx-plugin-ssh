// @vitest-environment happy-dom
// issue #370 回归守卫：批量条「命令 → 上传」切换时目标目录要预填终端 cwd
// （OSC 7/633 跟踪，与终端拖拽上传同一解析链），不再停留上次使用的旧目录；
// cwd 未知（shell 集成未上报/刚连接）保持既有语义：上次使用目录 → 远端主目录。
import { computed, createApp, defineComponent, h, nextTick, ref, type Ref } from "vue";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useBatchUpload } from "./useBatchUpload";
import { pluginStore } from "../lib/pluginStore";

/** useBatchUpload 的 pluginStore 键名（上次使用目录）。 */
const UPLOAD_DIR_KEY = "ssh-batch-upload-dir";

/** 在有组件实例的 setup 内运行（composable 注册 onBeforeUnmount，裸调用会
 * 产生 Vue warning）。 */
function insideComponent<T>(fn: () => T): T {
  let result!: T;
  const app = createApp(defineComponent({
    setup() {
      result = fn();
      return () => h("div");
    },
  }));
  app.mount(document.createElement("div"));
  return result;
}

/** 挂载批量上传 composable；返回实例与 cwd ref（用例里模拟终端 cd）。 */
function mountUpload(options?: { cwd?: string; home?: string; sftpHome?: string }) {
  const terminalCwd = ref(options?.cwd ?? "");
  const upload = insideComponent(() => useBatchUpload({
    t: (key) => key,
    showError: vi.fn(),
    uploadSource: vi.fn(async (): Promise<boolean> => true),
    batchTargets: ref([]),
    batchSelected: ref([]),
    homeDir: computed(() => options?.home ?? "/home/demo"),
    terminalCwd,
    sftpHomePath: ref(options?.sftpHome ?? "/home/demo"),
    fileInput: ref(undefined),
  }));
  return { upload, terminalCwd: terminalCwd as Ref<string> };
}

beforeEach(() => {
  pluginStore.removeItem(UPLOAD_DIR_KEY);
});

describe("useBatchUpload enterUploadMode prefill (#370)", () => {
  it("prefills the target directory with the terminal cwd when switching to upload mode", () => {
    const { upload } = mountUpload({ cwd: "/var/www" });
    expect(upload.uploadDir.value).toBe("");
    upload.setBatchMode("upload");
    expect(upload.batchMode.value).toBe("upload");
    expect(upload.uploadDir.value).toBe("/var/www");
  });

  it("expands a ~ cwd against the sftp home", () => {
    const { upload } = mountUpload({ cwd: "~/logs", sftpHome: "/home/demo" });
    upload.setBatchMode("upload");
    expect(upload.uploadDir.value).toBe("/home/demo/logs");
  });

  it("collapses trailing slashes and dot segments in the cwd", () => {
    const { upload } = mountUpload({ cwd: "/opt/app///bin/./" });
    upload.setBatchMode("upload");
    expect(upload.uploadDir.value).toBe("/opt/app/bin");
  });

  it("keeps the last-used directory when the terminal cwd is unknown", () => {
    pluginStore.setItem(UPLOAD_DIR_KEY, "/data/dist");
    const { upload } = mountUpload({ cwd: "" });
    upload.setBatchMode("upload");
    expect(upload.uploadDir.value).toBe("/data/dist");
  });

  it("falls back to the remote home when cwd and last-used dir are both missing", () => {
    const { upload } = mountUpload({ cwd: "", home: "/home/demo" });
    upload.setBatchMode("upload");
    expect(upload.uploadDir.value).toBe("/home/demo");
  });

  it("resyncs to the new cwd on re-entry after the shell moved elsewhere", () => {
    const { upload, terminalCwd } = mountUpload({ cwd: "/var/www" });
    upload.setBatchMode("upload");
    expect(upload.uploadDir.value).toBe("/var/www");
    upload.setBatchMode("command");
    // 模拟终端里 cd：cwd 跟踪独立于「跟随终端」开关持续更新。
    terminalCwd.value = "/tmp/build";
    upload.setBatchMode("upload");
    expect(upload.uploadDir.value).toBe("/tmp/build");
  });

  it("persists the resolved directory for the next session fallback", async () => {
    const { upload } = mountUpload({ cwd: "/var/www" });
    upload.setBatchMode("upload");
    await nextTick();
    expect(pluginStore.getItem(UPLOAD_DIR_KEY)).toBe("/var/www");
  });
});
