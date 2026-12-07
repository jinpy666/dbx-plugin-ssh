// @vitest-environment happy-dom
// 提交为镜像弹窗：仓库/标签即时校验与 payload 形状（执行在父层）。
import { afterEach, describe, expect, it } from "vitest";
import { flushPromises, mount } from "@vue/test-utils";
import DockerCommitDialog from "./DockerCommitDialog.vue";

const t = (key: string) => key;

function mountDialog(overrides: Record<string, unknown> = {}) {
  return mount(DockerCommitDialog, {
    props: { t, open: true, containerName: "web", busy: false, error: "", ...overrides },
  });
}

function q<T extends HTMLElement>(selector: string): T | null {
  return document.querySelector<T>(selector);
}

async function typeInto(selector: string, value: string): Promise<void> {
  const input = q<HTMLInputElement>(selector);
  if (!input) throw new Error(`missing input ${selector}`);
  input.value = value;
  input.dispatchEvent(new Event("input"));
  await flushPromises();
}

async function setChecked(selector: string, checked: boolean): Promise<void> {
  const input = q<HTMLInputElement>(selector);
  if (!input) throw new Error(`missing input ${selector}`);
  input.checked = checked;
  input.dispatchEvent(new Event("change"));
  await flushPromises();
}

afterEach(() => {
  document.body.innerHTML = "";
});

describe("DockerCommitDialog", () => {
  it("emits the trimmed payload with the default tag", async () => {
    const wrapper = mountDialog();
    await flushPromises();
    await typeInto('[data-test="docker-commit-repository"]', " team/app ");
    await typeInto('[data-test="docker-commit-message"]', " before upgrade ");
    q<HTMLButtonElement>('[data-test="docker-commit-submit"]')?.click();
    await flushPromises();
    expect(wrapper.emitted("submit")).toEqual([
      [{ repository: "team/app", tag: "latest", message: "before upgrade", pause: true }],
    ]);
    wrapper.unmount();
  });

  it("rejects a repository that already carries a tag", async () => {
    const wrapper = mountDialog();
    await flushPromises();
    await typeInto('[data-test="docker-commit-repository"]', "team/app:1.0");
    q<HTMLButtonElement>('[data-test="docker-commit-submit"]')?.click();
    await flushPromises();
    expect(wrapper.emitted("submit")).toBeUndefined();
    expect(document.body.textContent).toContain("docker.commitRepositoryRequired");
    wrapper.unmount();
  });

  it("rejects an invalid tag", async () => {
    const wrapper = mountDialog();
    await flushPromises();
    await typeInto('[data-test="docker-commit-repository"]', "team/app");
    await typeInto('[data-test="docker-commit-tag"]', "bad tag");
    q<HTMLButtonElement>('[data-test="docker-commit-submit"]')?.click();
    await flushPromises();
    expect(wrapper.emitted("submit")).toBeUndefined();
    expect(document.body.textContent).toContain("docker.commitTagInvalid");
    wrapper.unmount();
  });

  it("passes pause=false when the box is cleared", async () => {
    const wrapper = mountDialog();
    await flushPromises();
    await typeInto('[data-test="docker-commit-repository"]', "team/app");
    await setChecked('[data-test="docker-commit-pause"]', false);
    q<HTMLButtonElement>('[data-test="docker-commit-submit"]')?.click();
    await flushPromises();
    expect(wrapper.emitted("submit")?.[0]?.[0]).toMatchObject({ pause: false });
    wrapper.unmount();
  });
});
