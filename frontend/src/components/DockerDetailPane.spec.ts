// @vitest-environment happy-dom
import { describe, expect, it } from "vitest";
import { mount } from "@vue/test-utils";
import DockerDetailPane from "./DockerDetailPane.vue";

// 详情外壳：容器名/状态徽标 + 四个页签 + 收起按钮；页签内容按 activeTab
// v-show 切换（日志流/PTY 切走后仍常驻，由 DockerWindow 保活）。

const t = (key: string) => key;
const container = {
  id: "3f2a1b4c5d6e",
  name: "web-1",
  image: "nginx:1.27",
  state: "running",
  status: "Up 2 hours",
  ports: "8080->80/tcp",
  createdAt: "2026-11-20",
};

function mountDetail(activeTab: "logs" | "files" | "terminal" | "monitor" = "logs") {
  return mount(DockerDetailPane, {
    props: { t, container, activeTab },
    slots: {
      logs: "<div class='slot-logs' />",
      files: "<div class='slot-files' />",
      terminal: "<div class='slot-terminal' />",
      monitor: "<div class='slot-monitor' />",
    },
  });
}

function pageDisplay(wrapper: ReturnType<typeof mountDetail>, page: string) {
  return (wrapper.find(`[data-page='${page}']`).element as HTMLElement).style.display;
}

describe("DockerDetailPane", () => {
  it("renders the container identity and four tabs", () => {
    const wrapper = mountDetail();
    expect(wrapper.find(".docker-detail-name").text()).toBe("web-1");
    expect(wrapper.find(".docker-detail-name").attributes("title")).toBe(container.name);
    expect(wrapper.find(".docker-badge").text()).toBe("running");
    expect(wrapper.find(".docker-badge").classes()).toContain("docker-state-running");
    expect(wrapper.findAll("[role='tab']").map((tab) => tab.attributes("data-test"))).toEqual([
      "docker-detail-tab-logs",
      "docker-detail-tab-files",
      "docker-detail-tab-terminal",
      "docker-detail-tab-monitor",
    ]);
    expect(wrapper.find("[role='tablist']").attributes("aria-label")).toBe("docker.title");
    wrapper.unmount();
  });

  it("shows only the active page and emits tab changes on click", async () => {
    const wrapper = mountDetail();
    expect(pageDisplay(wrapper, "logs")).not.toBe("none");
    expect(pageDisplay(wrapper, "files")).toBe("none");

    await wrapper.find("[data-test='docker-detail-tab-files']").trigger("click");
    expect(wrapper.emitted("update:activeTab")).toEqual([["files"]]);
    wrapper.unmount();
  });

  it("moves between tabs with arrow keys", async () => {
    const wrapper = mountDetail();
    const tablist = wrapper.find("[role='tablist']");
    await tablist.trigger("keydown", { key: "ArrowRight" });
    expect(wrapper.emitted("update:activeTab")?.at(-1)).toEqual(["files"]);
    await tablist.trigger("keydown", { key: "ArrowLeft" });
    expect(wrapper.emitted("update:activeTab")?.at(-1)).toEqual(["monitor"]);
    wrapper.unmount();
  });

  it("emits close from the detail header", async () => {
    const wrapper = mountDetail();
    await wrapper.find("[data-test='docker-detail-close']").trigger("click");
    expect(wrapper.emitted("close")).toEqual([[]]);
    wrapper.unmount();
  });

  it("falls back to the id prefix without a name", () => {
    const wrapper = mount(DockerDetailPane, {
      props: { t, container: { ...container, name: "" }, activeTab: "logs" },
      slots: { logs: "<div />" },
    });
    expect(wrapper.find(".docker-detail-name").text()).toBe(container.id.slice(0, 12));
    wrapper.unmount();
  });
});
