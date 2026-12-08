// @vitest-environment happy-dom
// 资源详情弹窗：投影字段、IPAM/usedBy 表格、loading/error/empty 与关闭事件。
import { afterEach, describe, expect, it } from "vitest";
import { flushPromises, mount } from "@vue/test-utils";
import DockerResourceDetailsDialog from "./DockerResourceDetailsDialog.vue";
import { dockerResourceDetailsPayload } from "../lib/dockerResourceDetails";
import type { DockerResourceKind } from "../lib/dockerResources";

const t = (key: string, values?: Record<string, string | number>) =>
  values ? `${key} ${Object.values(values).join(" ")}` : key;

const IMAGE = dockerResourceDetailsPayload(
  {
    resource: "images",
    id: "sha256:1a2b3c4d5e6f7081",
    details: {
      id: "sha256:1a2b3c4d5e6f7081",
      repoTags: ["nginx:1.27", "nginx:latest"],
      repoDigests: [`repo@sha256:${"a".repeat(64)}`],
      createdAt: "2026-11-20T08:15:04Z",
      size: "142MB",
      sizeBytes: 142_000_000,
      architecture: "amd64",
      os: "linux",
      author: "NGINX",
      labels: { maintainer: "nginx" },
    },
    usedBy: [{ id: "a1b2c3d4e5f60718293a4b5c6d7e8f90", name: "web", state: "running" }],
  },
  "images",
  "sha256:1a2b3c4d5e6f7081",
);

const NETWORK = dockerResourceDetailsPayload(
  {
    resource: "networks",
    id: "3c4d5e6f7081",
    details: {
      id: "3c4d5e6f7081",
      name: "app-net",
      driver: "bridge",
      scope: "local",
      internal: true,
      attachable: true,
      labels: { project: "dbx" },
      ipam: [{ subnet: "172.18.0.0/16", gateway: "172.18.0.1" }],
    },
    usedBy: [],
  },
  "networks",
  "3c4d5e6f7081",
);

function mountDialog(overrides: Record<string, unknown> = {}) {
  return mount(DockerResourceDetailsDialog, {
    props: {
      t,
      open: true,
      kind: "images" as DockerResourceKind,
      id: "sha256:1a2b3c4d5e6f7081",
      label: "nginx:1.27",
      payload: IMAGE,
      loading: false,
      error: "",
      ...overrides,
    },
  });
}

afterEach(() => {
  document.body.innerHTML = "";
});

describe("DockerResourceDetailsDialog", () => {
  it("renders the projected image summary and usedBy rows", async () => {
    const wrapper = mountDialog();
    await flushPromises();
    const summary = document.querySelector("[data-test='docker-resource-details-summary']");
    expect(summary?.textContent).toContain("sha256:1a2b3c4d5e6f7081");
    expect(summary?.textContent).toContain("nginx:1.27");
    expect(summary?.textContent).toContain("142MB");
    expect(summary?.textContent).toContain("amd64");
    expect(document.body.textContent).toContain("maintainer");
    expect(document.body.textContent).not.toContain("config.Env");
    const rows = document.querySelectorAll("[data-test='docker-resource-details-used-by-row']");
    expect(rows).toHaveLength(1);
    expect(rows[0].textContent).toContain("web");
    expect(rows[0].textContent).toContain("running");
    wrapper.unmount();
  });

  it("renders IPAM rows and the empty usedBy hint for networks", async () => {
    const wrapper = mountDialog({
      kind: "networks",
      id: "3c4d5e6f7081",
      label: "app-net",
      payload: NETWORK,
    });
    await flushPromises();
    const ipam = document.querySelector("[data-test='docker-resource-details-ipam']");
    expect(ipam?.textContent).toContain("172.18.0.0/16");
    expect(ipam?.textContent).toContain("172.18.0.1");
    expect(document.body.textContent).toContain("docker.resourceDetailsUsedByEmpty");
    const usedBy = document.querySelector("[data-test='docker-resource-details-used-by']");
    expect(usedBy?.textContent).toContain("docker.resourceDetailsUsedBy");
    wrapper.unmount();
  });

  it("shows loading, error and empty states", async () => {
    const loading = mountDialog({ loading: true, payload: null });
    await flushPromises();
    expect(document.body.textContent).toContain("docker.resourceDetailsLoading");
    loading.unmount();

    const failed = mountDialog({ payload: null, error: "daemon denied" });
    await flushPromises();
    const alert = document.querySelector("[data-test='docker-resource-details-error']");
    expect(alert?.textContent).toContain("docker.resourceDetailsFailed");
    expect(alert?.textContent).toContain("daemon denied");
    failed.unmount();

    const empty = mountDialog({ payload: null });
    await flushPromises();
    expect(document.querySelector("[data-test='docker-resource-details-empty']")).not.toBeNull();
    empty.unmount();
  });

  it("emits close from the header button", async () => {
    const wrapper = mountDialog();
    await flushPromises();
    document.querySelector<HTMLButtonElement>("[data-test='docker-resource-details-close']")?.click();
    await flushPromises();
    expect(wrapper.emitted("close")).toEqual([[]]);
    wrapper.unmount();
  });

  it("renders nothing while closed", async () => {
    const wrapper = mountDialog({ open: false });
    await flushPromises();
    expect(document.querySelector("[data-test='docker-resource-details-summary']")).toBeNull();
    wrapper.unmount();
  });
});
