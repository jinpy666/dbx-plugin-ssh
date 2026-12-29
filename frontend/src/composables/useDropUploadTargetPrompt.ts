import { computed, nextTick, ref, watch, type Ref } from "vue";
import { displayPathToWire, hasWireEscapes, wireEscapeEncodedBytes } from "../lib/sftpName";
import { normalizeDropTargetDir, resolveDropTargetDir } from "../lib/terminalInteraction";

/** 拖入上传落点询问（自 useUploadChain 纯搬移）：终端 cwd（OSC 7/633）优先，
 * 其次远端主目录，最后兜底面板目录——终端拖拽只在面板关闭时接收，面板目录
 * 此刻不可见，仅作旧 sidecar 兜底。弹窗展示的就是这里的解析结果。
 * 与 askUploadDuplicate 同款单槽互斥（promise 链）：两个拖入批次先后落点
 * 询问时，后问覆盖 resolver 会把先问的 promise 顶成永久挂起（拖入静默
 * 卡死）；串成链后，后到者的询问在先到者结算完成后再占槽。 */
export function useDropUploadTargetPrompt(options: {
  currentPath: Ref<string>;
  sftpHomePath: Ref<string>;
  terminalCwd: Ref<string>;
  sftpNameEncodingState: Ref<string>;
}) {
  const { currentPath, sftpHomePath, terminalCwd, sftpNameEncodingState } = options;

  const dropUploadPrompt = ref<{ files: Array<{ name: string }> }>();
  const dropUploadTarget = ref<"cwd" | "custom">("cwd");

  const dropCwdTarget = computed(() => resolveDropTargetDir({ terminalCwd: terminalCwd.value || undefined, sftpHome: sftpHomePath.value || undefined, fallback: currentPath.value }));
  // M17 增量②：上传落点的 wire 形式（弹窗仍展示 dropCwdTarget 的显示形式）。
  // shell cwd 回读与 sftp home 探测结果是显示文本，latin-1 下经 displayPathToWire
  // 转成 wire 形式（% 自转义、U+0080..FF → %XX、>U+00FF 按 UTF-8 兜底），与本地
  // 文件名 join 后整条符合 sidecar write_path_bytes 的「wire 目录前缀 + 用户新
  // 输入的显示末段」分工；fallback（面板当前目录）本身来自列表链的 wire 形式，
  // 原样透传。已知边界：shell cwd 回读中非 UTF-8 的服务器字节在终端解码层已
  // 丢失（U+FFFD），无法还原为 latin-1 字节（登记，不做恢复）。
  const dropCwdTargetWire = computed(() => resolveDropTargetDir({
    terminalCwd: wireDropDir(terminalCwd.value),
    sftpHome: wireDropDir(sftpHomePath.value),
    fallback: currentPath.value,
  }));

  /** latin-1 显示文本 → wire 形式（拖入上传的手输/shell cwd 目录）；auto 原样。 */
  function wireDropDir(dir: string | undefined): string | undefined {
    if (!dir) return dir;
    return sftpNameEncodingState.value === "latin-1" ? displayPathToWire(dir) : dir;
  }

  /** #374：GBK / GB18030 显示文本 → wire 形式（异步）。浏览器无 GBK 编码器，
   * 字节经 sidecar `ssh/terminal/encodeText` 编码后逐字节 `%XX` 转义（含
   * `%` 自转义，与 sidecar unescape_wire 字节级闭环）。 */
  async function wireDropDirEncoded(encoding: "gbk" | "gb18030", dir: string): Promise<string> {
    const payload = await window.dbxPlugin.request<{ base64: string }>("ssh/terminal/encodeText", { encoding, text: dir });
    return wireEscapeEncodedBytes(window.dbxPlugin.decodeBase64(payload.base64));
  }

  /** #374：cwd 选项落点的 wire 形式（异步版，GBK/GB18030 用）。落点解析与
   * dropCwdTargetWire 同源：面板当前目录 fallback 已是列表链 wire 形式（原样
   * 透传），shell cwd / sftp home 是显示文本（GBK 下需编码转换；latin-1 走
   * 同步 displayPathToWire，auto 原样）。 */
  async function dropCwdTargetWireAsync(): Promise<string> {
    const resolved = dropCwdTarget.value;
    const encoding = sftpNameEncodingState.value;
    if (encoding !== "gbk" && encoding !== "gb18030") return dropCwdTargetWire.value;
    if (resolved === currentPath.value && hasWireEscapes(currentPath.value)) return resolved;
    return wireDropDirEncoded(encoding, resolved);
  }

  /** #374：自定义目录（手输显示文本）→ wire 形式（GBK/GB18030 异步编码）。 */
  async function wireDropDirAsync(dir: string | undefined): Promise<string | undefined> {
    if (!dir) return dir;
    const encoding = sftpNameEncodingState.value;
    if (encoding !== "gbk" && encoding !== "gb18030") return wireDropDir(dir);
    return wireDropDirEncoded(encoding, dir);
  }

  const dropUploadPathInput = ref("");
  const dropUploadPathInputEl = ref<HTMLInputElement>();

  let dropUploadResolver: ((choice: "cancel" | "cwd" | { dir: string }) => void) | undefined;
  let dropUploadAskChain: Promise<unknown> = Promise.resolve();

  function askDropUploadTarget(files: Array<{ name: string }>): Promise<"cancel" | "cwd" | { dir: string }> {
    const asked = dropUploadAskChain.then(
      () =>
        new Promise<"cancel" | "cwd" | { dir: string }>((resolve) => {
          dropUploadTarget.value = "cwd";
          dropUploadPathInput.value = "";
          dropUploadResolver = resolve;
          dropUploadPrompt.value = { files };
        }),
    );
    dropUploadAskChain = asked.catch(() => undefined);
    return asked;
  }

  // 选中“指定目录”即聚焦路径输入框（禁用态拿不到焦点，所以不在打开时聚焦）：
  // 键盘流为拖入 → Tab/方向键切到自定义 → 直接输入 → Enter 提交。
  watch(dropUploadTarget, async (target) => {
    if (target !== "custom") return;
    await nextTick();
    dropUploadPathInputEl.value?.focus();
  });

  function confirmDropUpload() {
    if (!dropUploadPrompt.value) return;
    if (dropUploadTarget.value === "custom") {
      // 相对路径的解析基准必须是显示文本：cwd 回退到面板 `currentPath`（列表链
      // 的 wire 形式）且 latin-1 下带 `%XX` 转义时不能拼接——拼完再经 wireDropDir
      // 会把 `%E9` 二次转义成 `%25E9`；此时相对路径按原样下发，由后端归一并前置报错。
      const wireFallback = sftpNameEncodingState.value === "latin-1" && dropCwdTarget.value === currentPath.value && hasWireEscapes(currentPath.value);
      const dir = normalizeDropTargetDir(dropUploadPathInput.value, {
        home: sftpHomePath.value || undefined,
        cwd: wireFallback ? undefined : dropCwdTarget.value,
      });
      if (!dir) return;
      resolveDropUpload({ dir });
      return;
    }
    resolveDropUpload("cwd");
  }

  function resolveDropUpload(choice: "cancel" | "cwd" | { dir: string }) {
    dropUploadPrompt.value = undefined;
    const resolve = dropUploadResolver;
    dropUploadResolver = undefined;
    resolve?.(choice);
  }

  return {
    dropUploadPrompt,
    dropUploadTarget,
    dropCwdTarget,
    dropCwdTargetWire,
    dropCwdTargetWireAsync,
    wireDropDir,
    wireDropDirAsync,
    dropUploadPathInput,
    dropUploadPathInputEl,
    askDropUploadTarget,
    confirmDropUpload,
    resolveDropUpload,
  };
}
