// @vitest-environment happy-dom
import { afterEach, describe, expect, it } from "vitest";
import { flushPromises, mount } from "@vue/test-utils";
import DockerActionConfirmDialog from "./DockerActionConfirmDialog.vue";

// kill/rm 强制确认弹窗（自 DockerPanel 外抽）：只呈现动作名与影响面文案，
// 确认状态机在父层。reka Dialog portal 到 body，直接查询 document.body。

const t = (key: string, values?: Record<string, string | number>) =>
  values ? `${key}|${JSON.stringify(values)}` : key;

function mountDialog(target: { id: string; name: string; action: "kill" | "rm" | "start" } | null, extra: Partial<{ busy: boolean; cli: string }> = {}) {
  return mount(DockerActionConfirmDialog, {
    props: { t, target, busy: false, cli: "docker", ...extra },
  });
}

const body = () => document.body;

afterEach(() => {
  document.body.innerHTML = "";
});

describe("DockerActionConfirmDialog", () => {
  it("renders nothing without a target", async () => {
    const wrapper = mountDialog(null);
    await flushPromises();
    expect(body().querySelector(".docker-dialog")).toBeNull();
    wrapper.unmount();
  });

  it("renders the action label and the impact text with the CLI name", async () => {
    const wrapper = mountDialog({ id: "c1", name: "web", action: "rm" }, { cli: "podman" });
    await flushPromises();
    const title = body().querySelector(".docker-dialog-header")?.textContent ?? "";
    expect(title).toContain("docker.confirmTitle");
    expect(title).toContain("docker.actionRemove");
    const text = body().querySelector(".docker-confirm-body")?.textContent ?? "";
    expect(text).toContain('"cli":"podman"');
    expect(text).toContain('"action":"rm"');
    expect(text).toContain('"name":"web"');
    wrapper.unmount();
  });

  it("falls back to the default docker CLI when no engine CLI is configured", async () => {
    const wrapper = mountDialog({ id: "c1", name: "web", action: "kill" }, { cli: "" });
    await flushPromises();
    const text = body().querySelector(".docker-confirm-body")?.textContent ?? "";
    expect(text).toContain('"cli":"docker"');
    expect(text).not.toContain('"cli":""');
    wrapper.unmount();
  });

  it("maps every action to its label key", async () => {
    for (const [action, key] of [
      ["start", "docker.actionStart"],
      ["kill", "docker.actionKill"],
      ["rm", "docker.actionRemove"],
    ] as const) {
      const wrapper = mountDialog({ id: "c1", name: "web", action });
      await flushPromises();
      expect(body().querySelector(".docker-dialog-header")?.textContent).toContain(key);
      wrapper.unmount();
      document.body.innerHTML = "";
    }
  });

  it("emits accepted=true from the danger button and false from cancel/close", async () => {
    const wrapper = mountDialog({ id: "c1", name: "web", action: "kill" });
    await flushPromises();

    body().querySelector<HTMLButtonElement>(".docker-danger-button")!.click();
    await flushPromises();
    expect(wrapper.emitted("confirm")).toEqual([[true]]);

    body().querySelector<HTMLButtonElement>(".docker-secondary-button")!.click();
    await flushPromises();
    expect(wrapper.emitted("confirm")).toEqual([[true], [false]]);

    body().querySelector<HTMLButtonElement>(".docker-dialog-header .icon-button")!.click();
    await flushPromises();
    expect(wrapper.emitted("confirm")).toEqual([[true], [false], [false]]);
    wrapper.unmount();
  });

  it("disables both actions and shows the busy label while the action runs", async () => {
    const wrapper = mountDialog({ id: "c1", name: "web", action: "rm" }, { busy: true });
    await flushPromises();
    const danger = body().querySelector<HTMLButtonElement>(".docker-danger-button")!;
    const cancel = body().querySelector<HTMLButtonElement>(".docker-secondary-button")!;
    expect(danger.disabled).toBe(true);
    expect(cancel.disabled).toBe(true);
    expect(danger.textContent).toContain("docker.actionBusy");
    wrapper.unmount();
  });
});
