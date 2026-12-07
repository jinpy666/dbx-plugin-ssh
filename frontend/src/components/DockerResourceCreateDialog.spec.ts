// @vitest-environment happy-dom
// 卷/网络创建弹窗：字段预置、即时校验与请求 payload（执行在父层）。
import { afterEach, describe, expect, it } from "vitest";
import { flushPromises, mount } from "@vue/test-utils";
import DockerResourceCreateDialog from "./DockerResourceCreateDialog.vue";

const t = (key: string) => key;

function mountDialog(overrides: Record<string, unknown> = {}) {
  return mount(DockerResourceCreateDialog, {
    props: { t, open: true, kind: "volumes", busy: false, error: "", ...overrides },
  });
}

function q<T extends HTMLElement>(selector: string): T | null {
  return document.querySelector<T>(selector);
}

async function typeInto(selector: string, value: string): Promise<void> {
  const input = q<HTMLInputElement | HTMLTextAreaElement>(selector);
  if (!input) throw new Error(`missing ${selector}`);
  input.value = value;
  input.dispatchEvent(new Event("input"));
  await flushPromises();
}

afterEach(() => {
  document.body.innerHTML = "";
});

describe("DockerResourceCreateDialog", () => {
  it("prefills the volume driver and submits the parsed request", async () => {
    const wrapper = mountDialog();
    await flushPromises();
    expect(q<HTMLInputElement>('[data-test="docker-resource-create-driver"]')?.value).toBe("local");
    await typeInto('[data-test="docker-resource-create-name"]', "dbx-data");
    await typeInto('[data-test="docker-resource-create-labels"]', "team=dbx\n");
    q<HTMLButtonElement>('[data-test="docker-resource-create-submit"]')?.click();
    await flushPromises();
    expect(wrapper.emitted("submit")).toEqual([
      [{ resource: "volumes", name: "dbx-data", driver: "local", labels: ["team=dbx"] }],
    ]);
    wrapper.unmount();
  });

  it("blocks submission and explains an invalid name", async () => {
    const wrapper = mountDialog();
    await flushPromises();
    await typeInto('[data-test="docker-resource-create-name"]', "-bad");
    q<HTMLButtonElement>('[data-test="docker-resource-create-submit"]')?.click();
    await flushPromises();
    expect(wrapper.emitted("submit")).toBeUndefined();
    expect(document.body.textContent).toContain("docker.createNameInvalid");
    wrapper.unmount();
  });

  it("offers the internal-network switch only for networks", async () => {
    const volumes = mountDialog();
    await flushPromises();
    expect(q('[data-test="docker-resource-create-internal"]')).toBeNull();
    volumes.unmount();

    const networks = mountDialog({ kind: "networks" });
    await flushPromises();
    expect(q('[data-test="docker-resource-create-internal"]')).not.toBeNull();
    expect(q<HTMLInputElement>('[data-test="docker-resource-create-driver"]')?.value).toBe("bridge");
    networks.unmount();
  });

  it("sends internal=true for the network kind", async () => {
    const wrapper = mountDialog({ kind: "networks" });
    await flushPromises();
    await typeInto('[data-test="docker-resource-create-name"]', "dbx-net");
    const toggle = q<HTMLInputElement>('[data-test="docker-resource-create-internal"]');
    toggle!.checked = true;
    toggle!.dispatchEvent(new Event("change"));
    await flushPromises();
    q<HTMLButtonElement>('[data-test="docker-resource-create-submit"]')?.click();
    await flushPromises();
    expect(wrapper.emitted("submit")?.[0]?.[0]).toMatchObject({
      resource: "networks",
      name: "dbx-net",
      internal: true,
    });
    wrapper.unmount();
  });
});
