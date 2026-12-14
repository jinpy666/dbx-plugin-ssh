// @vitest-environment happy-dom
// Issue #209：连接后自动根展开（ensureSideTreeRoot）失败不弹全局错误横幅；
// 用户手动展开/刷新失败仍要有反馈。
import { ref } from "vue";
import { describe, expect, it, vi } from "vitest";
import { useSftpSidebar } from "./useSftpSidebar";

function setup(session = ref<{ sessionId?: string }>({ sessionId: "s1" })) {
  const invoke = vi.fn<(cmd: string, args: Record<string, unknown>) => Promise<unknown>>();
  (window as unknown as { dbxPlugin: { invoke: typeof invoke } }).dbxPlugin = { invoke };
  const showError = vi.fn();
  const sidebar = useSftpSidebar({
    t: (key) => key,
    showError,
    session,
    sudoMode: ref(false),
    sftpHomePath: ref(""),
    sftpShowHidden: ref(false),
    pathFromUri: (uri) => uri.replace(/^[a-z]+:\/\//, ""),
  });
  return { invoke, showError, sidebar, session };
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("useSftpSidebar stale listing guards (issue #365)", () => {
  it("会话切换后迟到的旧目录列表不挂回新会话的树", async () => {
    const { invoke, sidebar, session } = setup();
    let release: (value: unknown) => void = () => {};
    invoke.mockImplementationOnce(() => new Promise((resolve) => { release = resolve; }));

    const expanding = sidebar.expandSideTreeNode(sidebar.sftpTree.value);
    // 多页续取在途时重连/换会话。
    session.value = { sessionId: "s2" };
    release({ entries: [{ uri: "file:///stale", name: "stale", kind: "directory" }] });
    await expanding;
    await flush();

    expect(sidebar.sftpTree.value.loaded).toBe(false);
    expect(sidebar.sftpTree.value.children).toHaveLength(0);
    expect(sidebar.sftpTree.value.loading).toBe(false);
  });

  it("刷新顶替在途请求后：旧请求不清掉新请求的 loading，也不报过时错误", async () => {
    const { invoke, showError, sidebar } = setup();
    const pending: Array<(value: unknown) => void> = [];
    const defer = () => new Promise((resolve) => { pending.push(resolve); });
    invoke.mockImplementationOnce(defer).mockImplementationOnce(defer);

    const first = sidebar.expandSideTreeNode(sidebar.sftpTree.value);
    sidebar.refreshSideTree();
    expect(sidebar.sftpTree.value.loading).toBe(true);

    // 旧请求先返回：必须被丢弃，且 loading 留给仍在途的新请求。
    pending[0]({ entries: [{ uri: "file:///stale", name: "stale", kind: "directory" }] });
    await first;
    await flush();
    expect(sidebar.sftpTree.value.loading).toBe(true);
    expect(sidebar.sftpTree.value.loaded).toBe(false);

    pending[1]({ entries: [{ uri: "file:///fresh", name: "fresh", kind: "directory" }] });
    await flush();
    expect(sidebar.sftpTree.value.loaded).toBe(true);
    expect(sidebar.sftpTree.value.loading).toBe(false);
    expect(sidebar.sftpTree.value.children.map((child) => child.name)).toEqual(["fresh"]);
    expect(showError).not.toHaveBeenCalled();
  });
});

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
