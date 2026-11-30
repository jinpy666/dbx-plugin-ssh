// @vitest-environment happy-dom
// Issue #209：连接后自动根展开（ensureSideTreeRoot）失败不弹全局错误横幅；
// 用户手动展开/刷新失败仍要有反馈。
import { ref } from "vue";
import { describe, expect, it, vi } from "vitest";
import { useSftpSidebar } from "./useSftpSidebar";

function setup() {
  const invoke = vi.fn<(cmd: string, args: Record<string, unknown>) => Promise<unknown>>();
  (window as unknown as { dbxPlugin: { invoke: typeof invoke } }).dbxPlugin = { invoke };
  const showError = vi.fn();
  const sidebar = useSftpSidebar({
    t: (key) => key,
    showError,
    session: ref({ sessionId: "s1" }),
    sudoMode: ref(false),
    sftpHomePath: ref(""),
    sftpShowHidden: ref(false),
    pathFromUri: (uri) => uri.replace(/^[a-z]+:\/\//, ""),
  });
  return { invoke, showError, sidebar };
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("useSftpSidebar error feedback (issue #209)", () => {
  it("自动根展开失败静默：不弹横幅，根保持未加载以便重试", async () => {
    const { invoke, showError, sidebar } = setup();
    expect(sidebar.sftpSideTab.value).toBe("tree");
    invoke.mockRejectedValueOnce(new Error("SFTP operation failed: No such file"));

    sidebar.ensureSideTreeRoot();
    await flush();

    expect(showError).not.toHaveBeenCalled();
    expect(sidebar.sftpTree.value.loaded).toBe(false);
    expect(sidebar.sftpTree.value.loading).toBe(false);

    // 之后再次 ensure 会重试并成功挂载。
    invoke.mockResolvedValueOnce({ entries: [{ uri: "file:///etc", name: "etc", kind: "directory" }] });
    sidebar.ensureSideTreeRoot();
    await flush();
    expect(sidebar.sftpTree.value.loaded).toBe(true);
  });

  it("用户手动展开失败仍弹出错误反馈", async () => {
    const { invoke, showError, sidebar } = setup();
    invoke.mockRejectedValueOnce(new Error("SFTP operation failed: Permission denied"));

    await sidebar.expandSideTreeNode(sidebar.sftpTree.value);

    expect(showError).toHaveBeenCalledTimes(1);
  });

  it("侧栏刷新按钮失败同样有反馈", async () => {
    const { invoke, showError, sidebar } = setup();
    invoke.mockRejectedValueOnce(new Error("boom"));

    sidebar.refreshSideTree();
    await flush();

    expect(showError).toHaveBeenCalledTimes(1);
  });
});
