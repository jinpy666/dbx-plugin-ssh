// @vitest-environment happy-dom
// 删标签确认弹窗：只呈现引用与影响面，确认/关闭由父层驱动。
import { afterEach, describe, expect, it } from "vitest";
import { flushPromises, mount } from "@vue/test-utils";
import DockerImageUntagDialog from "./DockerImageUntagDialog.vue";

const t = (key: string) => key;

function mountDialog(overrides: Record<string, unknown> = {}) {
  return mount(DockerImageUntagDialog, {
    props: {
      t,
      open: true,
      reference: "nginx:1.27",
      busy: false,
      error: "",
      ...overrides,
    },
  });
}

afterEach(() => {
  document.body.innerHTML = "";
});

describe("DockerImageUntagDialog", () => {
  it("shows the reference that will lose its tag", async () => {
    const wrapper = mountDialog();
    await flushPromises();
    const text = document.querySelector("[data-test='docker-untag-reference']")?.textContent ?? "";
    expect(text).toBe("nginx:1.27");
    expect(document.body.textContent).toContain("docker.imageUntagWarning");
    wrapper.unmount();
  });

  it("emits confirm and close", async () => {
    const wrapper = mountDialog();
    await flushPromises();
    document.querySelector<HTMLButtonElement>("[data-test='docker-untag-confirm']")?.click();
    await flushPromises();
    expect(wrapper.emitted("confirm")).toEqual([[]]);
    wrapper.unmount();
  });

  it("disables confirmation while busy and shows the error", async () => {
    const wrapper = mountDialog({ busy: true, error: "tag is in use" });
    await flushPromises();
    expect(
      document.querySelector<HTMLButtonElement>("[data-test='docker-untag-confirm']")?.disabled,
    ).toBe(true);
    expect(document.body.textContent).toContain("tag is in use");
    wrapper.unmount();
  });

  it("renders nothing while closed", async () => {
    const wrapper = mountDialog({ open: false });
    await flushPromises();
    expect(document.querySelector("[data-test='docker-untag-reference']")).toBeNull();
    wrapper.unmount();
  });
});
