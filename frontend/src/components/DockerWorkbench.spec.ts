// @vitest-environment happy-dom
import { afterEach, describe, expect, it } from "vitest";
import { flushPromises, mount } from "@vue/test-utils";
import DockerWorkbench from "./DockerWorkbench.vue";

// Docker 容器工作台（B4 文件页 + B5 终端页）：同一 Dialog 壳内两个 tab，
// 打开/重开时按 initialTab 复位；面板本体由各自既有测试覆盖，这里只锁壳层
// 契约（标题/tab 切换/关闭事件/条件渲染）。

const t = (key: string, values?: Record<string, string | number>) =>
  values ? `${key}|${JSON.stringify(values)}` : key;

const stubs = {
  DockerFilesPane: { template: "<div class='files-pane-stub' />" },
  DockerTerminalPane: { template: "<div class='terminal-pane-stub' />" },
};

function mountWorkbench(props: Partial<{ open: boolean; initialTab: "files" | "terminal"; target: { id: string; name?: string } | null }> = {}) {
  return mount(DockerWorkbench, {
    props: {
      t,
      open: true,
      target: { id: "c1", name: "web" },
      params: () => ({ target: "c1" }),
      ...props,
    },
    global: { stubs },
  });
}

const body = () => document.body;
const tabs = () => [...body().querySelectorAll<HTMLElement>(".docker-workbench-tab")];

afterEach(() => {
  document.body.innerHTML = "";
});

describe("DockerWorkbench", () => {
  it("renders the title with the container name and both tabs", async () => {
    const wrapper = mountWorkbench();
    await flushPromises();
    expect(body().querySelector(".docker-workbench-title")?.textContent).toContain("docker.filesTitle");
    expect(body().querySelector(".docker-workbench-title")?.textContent).toContain("web");
    expect(tabs().map((tab) => tab.textContent?.trim())).toEqual([
      "docker.filesTabFiles",
      "docker.terminalTabTerminal",
    ]);
    // 默认文件页。
    expect(tabs().map((tab) => tab.getAttribute("aria-selected"))).toEqual(["true", "false"]);
    expect(body().querySelector(".files-pane-stub")).not.toBeNull();
    expect(body().querySelector(".terminal-pane-stub")).toBeNull();
    wrapper.unmount();
  });

  it("switches to the terminal tab", async () => {
    const wrapper = mountWorkbench();
    await flushPromises();
    tabs()[1]!.click();
    await flushPromises();
    expect(tabs().map((tab) => tab.getAttribute("aria-selected"))).toEqual(["false", "true"]);
    expect(body().querySelector(".terminal-pane-stub")).not.toBeNull();
    expect(body().querySelector(".files-pane-stub")).toBeNull();
    wrapper.unmount();
  });

  it("honours initialTab and re-applies it when the dialog reopens", async () => {
    const wrapper = mountWorkbench({ initialTab: "terminal" });
    await flushPromises();
    expect(tabs()[1]!.getAttribute("aria-selected")).toBe("true");

    await wrapper.setProps({ open: false });
    await flushPromises();
    await wrapper.setProps({ open: true, initialTab: "files" });
    await flushPromises();
    expect(tabs()[0]!.getAttribute("aria-selected")).toBe("true");
    wrapper.unmount();
  });

  it("emits update:open when the close button is clicked", async () => {
    const wrapper = mountWorkbench();
    await flushPromises();
    body().querySelector<HTMLButtonElement>(".docker-workbench-close")!.click();
    expect(wrapper.emitted("update:open")).toEqual([[false]]);
    wrapper.unmount();
  });

  it("renders no body without a target", async () => {
    const wrapper = mountWorkbench({ target: null });
    await flushPromises();
    expect(body().querySelector(".docker-workbench-body")).toBeNull();
    wrapper.unmount();
  });
});
