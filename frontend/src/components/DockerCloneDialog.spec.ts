// @vitest-environment happy-dom
// 容器复制弹窗：名称预填、空白校验与 submit 形状（执行在父层）。
import { afterEach, describe, expect, it } from "vitest";
import { flushPromises, mount } from "@vue/test-utils";
import DockerCloneDialog from "./DockerCloneDialog.vue";

const t = (key: string) => key;

function mountDialog(overrides: Record<string, unknown> = {}) {
  return mount(DockerCloneDialog, {
    props: { t, open: true, sourceName: "web", busy: false, error: "", ...overrides },
  });
}

function input(): HTMLInputElement | null {
  return document.querySelector<HTMLInputElement>('[data-test="docker-clone-input"]');
}

async function setValue(value: string): Promise<void> {
  const element = input();
  if (!element) throw new Error("missing clone input");
  element.value = value;
  element.dispatchEvent(new Event("input"));
  await flushPromises();
}

function submit(): void {
  document.querySelector<HTMLButtonElement>('[data-test="docker-clone-submit"]')?.click();
}

afterEach(() => {
  document.body.innerHTML = "";
});

describe("DockerCloneDialog", () => {
  it("prefills the source name with -copy", async () => {
    const wrapper = mountDialog();
    await flushPromises();
    expect(input()?.value).toBe("web-copy");
    wrapper.unmount();
  });

  it("submits the trimmed new name", async () => {
    const wrapper = mountDialog();
    await flushPromises();
    await setValue("  web-copy-2 ");
    submit();
    await flushPromises();
    expect(wrapper.emitted("submit")).toEqual([["web-copy-2"]]);
    wrapper.unmount();
  });

  it("rejects a blank name", async () => {
    const wrapper = mountDialog();
    await flushPromises();
    await setValue("   ");
    submit();
    await flushPromises();
    expect(wrapper.emitted("submit")).toBeUndefined();
    expect(document.body.textContent).toContain("docker.cloneEmpty");
    wrapper.unmount();
  });
});
