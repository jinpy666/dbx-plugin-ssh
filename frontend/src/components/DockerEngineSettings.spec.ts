// @vitest-environment happy-dom
import { afterEach, describe, expect, it } from "vitest";
import { flushPromises, mount } from "@vue/test-utils";
import DockerEngineSettings from "./DockerEngineSettings.vue";

// 引擎连接设置弹层（自 DockerPanel 外抽）：草稿本地持有、保存即校验
// （非法草稿不落盘、弹层保持打开），apply 上抛归一后的设置。popover 内容
// portal 到 body，直接查 document.body。

const t = (key: string) => key;

function mountEngine(settings = { cli: "docker", socket: "", host: "", sudo: false }) {
  return mount(DockerEngineSettings, { props: { t, settings } });
}

const body = () => document.body;
const fields = () => [...body().querySelectorAll<HTMLInputElement>(".docker-engine-popover input")];

async function open(wrapper: ReturnType<typeof mountEngine>) {
  (wrapper.vm as unknown as { toggle: () => void }).toggle();
  await flushPromises();
}

async function type(el: HTMLInputElement, value: string) {
  el.value = value;
  el.dispatchEvent(new Event("input", { bubbles: true }));
  el.dispatchEvent(new Event("change", { bubbles: true }));
  await flushPromises();
}

const hints = () => [...body().querySelectorAll(".docker-hint-error")].map((node) => node.textContent?.trim());

afterEach(() => {
  document.body.innerHTML = "";
});

describe("DockerEngineSettings", () => {
  it("seeds the draft from the current settings on open", async () => {
    const wrapper = mountEngine({ cli: "podman", socket: "", host: "tcp://10.0.0.2:2375", sudo: false });
    await open(wrapper);
    expect(fields().map((field) => field.value)).toEqual(["podman", "", "tcp://10.0.0.2:2375"]);
    wrapper.unmount();
  });

  it("applies a valid cli override", async () => {
    const wrapper = mountEngine();
    await open(wrapper);
    await type(fields()[0]!, "  podman  ");
    expect(wrapper.emitted("apply")).toEqual([[{ cli: "podman", socket: "", host: "", sudo: false }]]);
    wrapper.unmount();
  });

  it("rejects an invalid cli without applying", async () => {
    const wrapper = mountEngine();
    await open(wrapper);
    await type(fields()[0]!, "bad cli!");
    expect(wrapper.emitted("apply")).toBeUndefined();
    expect(hints()).toContain("docker.engineInvalidCli");
    wrapper.unmount();
  });

  it("rejects socket+host conflicts without applying", async () => {
    const wrapper = mountEngine();
    await open(wrapper);
    await type(fields()[1]!, "unix:///var/run/docker.sock");
    expect(wrapper.emitted("apply")).toEqual([[
      { cli: "docker", socket: "unix:///var/run/docker.sock", host: "", sudo: false },
    ]]);

    await type(fields()[2]!, "tcp://10.0.0.2:2375");
    expect(hints()).toContain("docker.engineConflict");
    // 仍是第一次成功 apply；冲突草稿没有第二次上抛。
    expect(wrapper.emitted("apply")).toHaveLength(1);
    wrapper.unmount();
  });

  it("rejects malformed endpoints", async () => {
    const wrapper = mountEngine();
    await open(wrapper);
    await type(fields()[1]!, "bad endpoint!");
    expect(wrapper.emitted("apply")).toBeUndefined();
    expect(hints()).toContain("docker.engineInvalidEndpoint");
    wrapper.unmount();
  });

  it("keeps sudo in the applied draft while editing cli", async () => {
    const wrapper = mountEngine({ cli: "docker", socket: "", host: "", sudo: true });
    await open(wrapper);
    await type(fields()[0]!, "podman");
    expect(wrapper.emitted("apply")).toEqual([[{ cli: "podman", socket: "", host: "", sudo: true }]]);
    wrapper.unmount();
  });

  it("reseeds the draft when the popover reopens", async () => {
    const wrapper = mountEngine({ cli: "docker", socket: "", host: "", sudo: false });
    await open(wrapper);
    await type(fields()[0]!, "podman");
    (wrapper.vm as unknown as { toggle: () => void }).toggle();
    await flushPromises();
    expect(body().querySelector(".docker-engine-popover")).toBeNull();

    await wrapper.setProps({ settings: { cli: "nerdctl", socket: "", host: "", sudo: false } });
    await open(wrapper);
    expect(fields()[0]!.value).toBe("nerdctl");
    wrapper.unmount();
  });
});
