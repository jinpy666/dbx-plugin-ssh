// @vitest-environment happy-dom
import { describe, expect, it } from "vitest";
import { flushPromises, mount } from "@vue/test-utils";
import MonitorTransferDialog from "./MonitorTransferDialog.vue";
import type { MonitorConnectionRow } from "../lib/monitorProtocol";

const t = (key: string, values?: Record<string, string | number>) =>
  values ? `${key} ${Object.values(values).join(" ")}` : key;

const hosts: MonitorConnectionRow[] = [
  { id: "a", name: "host-a", dbType: "ssh", connected: true, isConnected: true },
  { id: "b", name: "host-b", dbType: "ssh", connected: true, isConnected: true },
  { id: "c", name: "host-off", dbType: "ssh", connected: false, isConnected: false },
];

const api = {
  invoke: async (method: string, params?: unknown) => {
    if (method === "sftp/home") return { path: "/home/user" };
    if (method === "sftp/list") {
      const path = (params as { path: string }).path;
      if (path.endsWith(".log") || path.endsWith(".iso")) {
        throw new Error("not a directory");
      }
      return {
        entries:
          path === "/home/user"
            ? [
                { name: "app.log", kind: "file", size: 10 },
                { name: "big.iso", kind: "file", size: 2 * 1024 ** 3 },
                { name: "logs", kind: "directory" },
              ]
            : [{ name: "archive.log", kind: "file", size: 5 }],
      };
    }
    return {};
  },
};

async function mountDialog() {
  const wrapper = mount(MonitorTransferDialog, {
    props: { hosts, initialSourceId: "a", api, busy: false, t },
  });
  await flushPromises();
  return wrapper;
}

describe("MonitorTransferDialog", () => {
  it("loads both hosts' home directories and lists entries", async () => {
    const wrapper = await mountDialog();
    expect((wrapper.get('[data-testid="monitor-transfer-source-path"]').element as HTMLInputElement).value).toBe("/home/user");
    expect(wrapper.get('[data-testid="monitor-transfer-target-host"]').findAll("option")).toHaveLength(1);
    expect(wrapper.get('[data-testid="monitor-transfer-source-list"]').text()).toContain("app.log");
    expect(wrapper.get('[data-testid="monitor-transfer-target-list"]').text()).toContain("logs");
  });

  it("emits a relay plan for a selected file", async () => {
    const wrapper = await mountDialog();
    const file = wrapper.findAll('[data-testid="monitor-transfer-source-list"] button').find((button) => button.text().includes("app.log"));
    await file!.trigger("click");
    await wrapper.get('[data-testid="monitor-transfer-submit"]').trigger("click");
    expect(wrapper.emitted("submit")?.[0]?.[0]).toEqual({
      sourceConnectionId: "a",
      sourcePath: "/home/user/app.log",
      targetConnectionId: "b",
      targetDir: "/home/user",
      overwrite: false,
    });
  });

  it("disables submit for a relative source path", async () => {
    const wrapper = await mountDialog();
    const input = wrapper.get('[data-testid="monitor-transfer-source-path"]');
    await input.setValue("relative.log");
    await input.trigger("change");
    await flushPromises();
    expect(wrapper.get('[data-testid="monitor-transfer-submit"]').attributes("disabled")).toBeDefined();
  });

  it("enters a directory on double navigation and allows an overwrite toggle", async () => {
    const wrapper = await mountDialog();
    const dir = wrapper.findAll('[data-testid="monitor-transfer-source-list"] button').find((button) => button.text().includes("logs"));
    await dir!.trigger("click");
    await flushPromises();
    expect((wrapper.get('[data-testid="monitor-transfer-source-path"]').element as HTMLInputElement).value).toBe("/home/user/logs");
    expect(wrapper.get('[data-testid="monitor-transfer-source-list"]').text()).toContain("archive.log");
    expect(wrapper.find('[data-testid="monitor-transfer-dir-size"]').exists()).toBe(true);
    await wrapper.get('[data-testid="monitor-transfer-overwrite"]').setValue(true);
  });

  it("accepts a typed file path without reporting a directory error", async () => {
    const wrapper = await mountDialog();
    const input = wrapper.get('[data-testid="monitor-transfer-source-path"]');
    await input.setValue("/home/user/app.log");
    await input.trigger("change");
    await flushPromises();
    expect(wrapper.find('[data-testid="monitor-transfer-error"]').exists()).toBe(false);
    expect(wrapper.get('[data-testid="monitor-transfer-source-list"]').text()).toContain("app.log");
  });

  it("asks before sending a whole directory", async () => {
    const wrapper = await mountDialog();
    const logs = wrapper.findAll('[data-testid="monitor-transfer-source-list"] button').find((button) => button.text().includes("logs"));
    await logs!.trigger("click");
    await flushPromises();
    const submit = wrapper.get('[data-testid="monitor-transfer-submit"]');
    await submit.trigger("click");
    expect(wrapper.emitted("submit")).toBeUndefined();
    expect(wrapper.get('[data-testid="monitor-transfer-dir-confirm"]').text()).toContain("/home/user/logs");
    await submit.trigger("click");
    expect((wrapper.emitted("submit")?.[0]?.[0] as { sourcePath: string }).sourcePath).toBe("/home/user/logs");
  });

  it("re-arms the whole-directory confirmation after the selection changes", async () => {
    const wrapper = await mountDialog();
    const logs = wrapper.findAll('[data-testid="monitor-transfer-source-list"] button').find((button) => button.text().includes("logs"));
    await logs!.trigger("click");
    await flushPromises();
    const submit = wrapper.get('[data-testid="monitor-transfer-submit"]');
    await submit.trigger("click");
    expect(wrapper.emitted("submit")).toBeUndefined();

    // 改选另一个目录后，旧确认必须失效，第一次点击只能重新提示。
    const input = wrapper.get('[data-testid="monitor-transfer-source-path"]');
    await input.setValue("/home/user");
    await input.trigger("change");
    await flushPromises();
    await submit.trigger("click");
    expect(wrapper.emitted("submit")).toBeUndefined();
    expect(wrapper.get('[data-testid="monitor-transfer-dir-confirm"]').text()).toContain("/home/user");
  });

  it("shows the selected file size and asks twice above 1 GiB", async () => {
    const wrapper = await mountDialog();
    const big = wrapper.findAll('[data-testid="monitor-transfer-source-list"] button').find((button) => button.text().includes("big.iso"));
    await big!.trigger("click");

    expect(wrapper.get('[data-testid="monitor-transfer-size"]').text()).toContain("2.0 GiB");
    const submit = wrapper.get('[data-testid="monitor-transfer-submit"]');
    await submit.trigger("click");
    expect(wrapper.emitted("submit")).toBeUndefined();
    expect(wrapper.get('[data-testid="monitor-transfer-large-confirm"]').text()).toContain("2.0 GiB");
    expect(submit.text()).toContain("monitor.transferSubmitConfirm");

    await submit.trigger("click");
    expect((wrapper.emitted("submit")?.[0]?.[0] as { sourcePath: string }).sourcePath).toBe("/home/user/big.iso");
  });

  // issue #365：大目录分页把一次列表拉成多页 await，快速连续切目录时迟到的旧列表
  // 不得覆盖新视图。
  it("discards a stale source listing that resolves after a newer navigation (issue #365)", async () => {
    let releaseSlow: (value: unknown) => void = () => {};
    const racingApi = {
      invoke: async (method: string, params?: unknown) => {
        if (method === "sftp/home") return { path: "/home/user" };
        if (method === "sftp/list") {
          const path = (params as { path: string }).path;
          if (path === "/home/user/logs") return new Promise((resolve) => { releaseSlow = resolve; });
          if (path === "/home/user") {
            return { entries: [{ name: "logs", kind: "directory" }, { name: "docs", kind: "directory" }] };
          }
          return { entries: [{ name: `${path.split("/").pop()}-readme.txt`, kind: "file", size: 1 }] };
        }
        return {};
      },
    };
    const wrapper = mount(MonitorTransferDialog, { props: { hosts, initialSourceId: "a", api: racingApi, busy: false, t } });
    await flushPromises();
    const sourceList = () => wrapper.get('[data-testid="monitor-transfer-source-list"]').text();
    const click = async (name: string) => {
      await wrapper.findAll('[data-testid="monitor-transfer-source-list"] button').find((button) => button.text().includes(name))!.trigger("click");
      await flushPromises();
    };

    await click("logs");
    await click("docs");
    expect(sourceList()).toContain("docs-readme.txt");

    releaseSlow({ entries: [{ name: "stale-logs-entry.txt", kind: "file", size: 1 }] });
    await flushPromises();
    expect(sourceList()).not.toContain("stale-logs-entry");
    expect(sourceList()).toContain("docs-readme.txt");
  });
});
