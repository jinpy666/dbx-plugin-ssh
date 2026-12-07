// @vitest-environment happy-dom
// 清理确认弹窗只呈现预览/状态与上抛事件；预览数据面由 useDockerPrune 覆盖。
// reka Dialog 会 portal 到 body，断言直接查 document.body。
import { afterEach, describe, expect, it } from "vitest";
import { flushPromises, mount } from "@vue/test-utils";
import DockerPruneDialog from "./DockerPruneDialog.vue";
import type { DockerPrunePreview, DockerPruneTarget } from "../lib/dockerPrune";

const t = (key: string, values?: Record<string, string | number>) =>
  values ? `${key}|${JSON.stringify(values)}` : key;

function preview(overrides: Partial<DockerPrunePreview> = {}): DockerPrunePreview {
  return {
    available: true,
    needsSudo: false,
    target: "containers",
    count: 1,
    items: [{ id: "3f2a1b4c5d6e", label: "dbx-old-web", detail: "nginx:1.27 · Exited (0)" }],
    reclaimable: "163MB",
    reclaimableBytes: 163_000_000,
    ...overrides,
  };
}

function mountDialog(
  overrides: Partial<{
    open: boolean;
    target: DockerPruneTarget | null;
    preview: DockerPrunePreview | null;
    loading: boolean;
    applying: boolean;
    error: string;
    reclaimed: string;
  }> = {},
) {
  return mount(DockerPruneDialog, {
    props: {
      t,
      open: true,
      target: "containers",
      preview: preview(),
      loading: false,
      applying: false,
      error: "",
      reclaimed: "",
      ...overrides,
    },
  });
}

const body = () => document.body;

afterEach(() => {
  document.body.innerHTML = "";
});

describe("DockerPruneDialog", () => {
  it("renders nothing while closed", async () => {
    const wrapper = mountDialog({ open: false });
    await flushPromises();
    expect(body().querySelector(".docker-prune-dialog")).toBeNull();
    wrapper.unmount();
  });

  it("shows the target label, count, reclaimable size and every item", async () => {
    const wrapper = mountDialog();
    await flushPromises();
    const text = body().textContent ?? "";
    expect(text).toContain("docker.prunePreviewTitle");
    expect(text).toContain('"target":"docker.pruneTargetContainers"');
    expect(text).toContain('"count":1');
    expect(text).toContain("163MB");
    const items = body().querySelectorAll("[data-test='docker-prune-items'] li");
    expect(items).toHaveLength(1);
    expect(items[0].textContent).toContain("dbx-old-web");
    expect(items[0].getAttribute("title")).toBe("3f2a1b4c5d6e");
    wrapper.unmount();
  });

  it("reports an empty cleanup target", async () => {
    const wrapper = mountDialog({
      preview: preview({ count: 0, items: [], reclaimable: "0B" }),
    });
    await flushPromises();
    expect(body().querySelector("[data-test='docker-prune-empty']")).not.toBeNull();
    wrapper.unmount();
  });

  it("explains an unreachable engine and the sudo hint", async () => {
    const wrapper = mountDialog({
      preview: preview({ available: false, needsSudo: true, count: 0, items: [] }),
    });
    await flushPromises();
    const text = body().textContent ?? "";
    expect(text).toContain("docker.pruneUnavailable");
    expect(text).toContain("docker.pruneNeedsSudo");
    expect(
      body().querySelector<HTMLButtonElement>("[data-test='docker-prune-confirm']")?.disabled,
    ).toBe(true);
    wrapper.unmount();
  });

  it("emits apply from the confirm button", async () => {
    const wrapper = mountDialog();
    await flushPromises();
    body()
      .querySelector<HTMLButtonElement>("[data-test='docker-prune-confirm']")
      ?.click();
    await flushPromises();
    expect(wrapper.emitted("apply")).toEqual([[]]);
    wrapper.unmount();
  });

  it("disables confirmation while loading and shows the reclaimed size afterwards", async () => {
    const loading = mountDialog({ loading: true, preview: null });
    await flushPromises();
    expect(
      body().querySelector<HTMLButtonElement>("[data-test='docker-prune-confirm']")?.disabled,
    ).toBe(true);
    loading.unmount();

    const applied = mountDialog({ reclaimed: "163MB", preview: preview({ count: 0, items: [] }) });
    await flushPromises();
    expect(body().querySelector("[data-test='docker-prune-applied']")?.textContent).toContain(
      "163MB",
    );
    expect(
      body().querySelector<HTMLButtonElement>("[data-test='docker-prune-confirm']")?.disabled,
    ).toBe(true);
    applied.unmount();
  });

  it("surfaces the error text instead of the preview", async () => {
    const wrapper = mountDialog({ error: "Refusing to prune: drifted" });
    await flushPromises();
    const text = body().textContent ?? "";
    expect(text).toContain("Refusing to prune: drifted");
    expect(body().querySelector("[data-test='docker-prune-items']")).toBeNull();
    wrapper.unmount();
  });
});
