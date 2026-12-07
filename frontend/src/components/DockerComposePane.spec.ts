// @vitest-environment happy-dom
// Compose 面板：清单渲染、空态/不可用态与动作入口。
import { describe, expect, it, vi, beforeEach } from "vitest";
import { flushPromises, mount } from "@vue/test-utils";
import DockerComposePane from "./DockerComposePane.vue";

const t = (key: string, values?: Record<string, string | number>) =>
  values ? `${key}|${JSON.stringify(values)}` : key;

function stubHost(payload: unknown) {
  const invoke = vi.fn(async () => payload);
  (window as unknown as { dbxPlugin: { invoke: typeof invoke } }).dbxPlugin = { invoke };
  return invoke;
}

function mountPane(payload: unknown) {
  const invoke = stubHost(payload);
  const wrapper = mount(DockerComposePane, {
    props: { t, params: () => ({ target: "local" }), refreshSignal: () => 0 },
  });
  return { wrapper, invoke };
}

beforeEach(() => {
  document.body.innerHTML = "";
});

describe("DockerComposePane", () => {
  it("renders projects with the running ratio and config files", async () => {
    const { wrapper } = mountPane({
      available: true,
      needsSudo: false,
      composeVersion: "2.29.7",
      projects: [
        {
          name: "dbx",
          status: "running(2)",
          state: "running",
          running: 2,
          total: 2,
          configFiles: ["/srv/dbx/docker-compose.yml"],
        },
      ],
    });
    await flushPromises();
    const text = wrapper.text();
    expect(text).toContain("dbx");
    expect(text).toContain("2/2");
    expect(text).toContain("/srv/dbx/docker-compose.yml");
    expect(wrapper.find('[data-test="docker-compose-up-dbx"]').exists()).toBe(true);
    expect(wrapper.find('[data-test="docker-compose-down-dbx"]').exists()).toBe(true);
    wrapper.unmount();
  });

  it("shows the empty state when the engine has no projects", async () => {
    const { wrapper } = mountPane({
      available: true,
      needsSudo: false,
      composeVersion: "2.29.7",
      projects: [],
    });
    await flushPromises();
    expect(wrapper.find('[data-test="docker-compose-empty"]').exists()).toBe(true);
    wrapper.unmount();
  });

  it("explains the missing plugin and the sudo hint", async () => {
    const missing = mountPane({ available: false, needsSudo: false, projects: [] });
    await flushPromises();
    expect(missing.wrapper.text()).toContain("docker.composeUnavailable");
    missing.wrapper.unmount();

    const sudo = mountPane({ available: false, needsSudo: true, projects: [] });
    await flushPromises();
    expect(sudo.wrapper.text()).toContain("docker.composeNeedsSudo");
    sudo.wrapper.unmount();
  });

  it("keeps the table when a refresh fails after a successful load", async () => {
    const invoke = vi
      .fn()
      .mockResolvedValueOnce({
        available: true,
        needsSudo: false,
        composeVersion: "2.29.7",
        projects: [
          { name: "dbx", status: "running(1)", state: "running", running: 1, total: 1, configFiles: ["/srv/a.yml"] },
        ],
      })
      .mockRejectedValueOnce(new Error("daemon unreachable"));
    (window as unknown as { dbxPlugin: { invoke: typeof invoke } }).dbxPlugin = { invoke };
    const wrapper = mount(DockerComposePane, {
      props: { t, params: () => ({ target: "local" }), refreshSignal: () => 0 },
    });
    await flushPromises();
    await wrapper.find('[data-test="docker-compose-refresh"]').trigger("click");
    await flushPromises();
    expect(wrapper.text()).toContain("docker.composeLoadFailed");
    expect(wrapper.find('[data-test="docker-compose-table"]').exists()).toBe(true);
    expect(wrapper.text()).toContain("dbx");
    wrapper.unmount();
  });

  it("opens the confirm dialog when an action is clicked", async () => {
    const { wrapper } = mountPane({
      available: true,
      needsSudo: false,
      composeVersion: "2.29.7",
      projects: [
        { name: "dbx", status: "running(1)", state: "running", running: 1, total: 1, configFiles: ["/srv/a.yml"] },
      ],
    });
    await flushPromises();
    await wrapper.find('[data-test="docker-compose-stop-dbx"]').trigger("click");
    await flushPromises();
    expect(document.body.textContent).toContain("docker.composeActionTitle");
    wrapper.unmount();
  });
});
