// @vitest-environment happy-dom
// 资源表格只验证「数据 → 行/列 → 事件」接线；搜索过滤与 payload 归一化
// 分别由 dockerResources.spec.ts / useDockerResources.spec.ts 覆盖。
import { describe, expect, it } from "vitest";
import { mount } from "@vue/test-utils";
import DockerResourceList from "./DockerResourceList.vue";
import type { DockerImageRow, DockerNetworkRow, DockerVolumeRow } from "../lib/dockerResources";

const t = (key: string) => key;

const image: DockerImageRow = {
  id: "sha256:1a2b3c4d5e6f7081",
  repoTags: ["nginx:1.27", "nginx:latest"],
  repoDigests: [],
  createdAt: "2026-01-01",
  size: "142MB",
  sizeBytes: 142_000_000,
};
const volume: DockerVolumeRow = {
  name: "pgdata",
  driver: "local",
  scope: "local",
  mountpoint: "/var/lib/docker/volumes/pgdata/_data",
};
const network: DockerNetworkRow = {
  id: "0f1e2d3c4b5a",
  name: "app-net",
  driver: "bridge",
  scope: "local",
  internal: true,
};

function mountList(extra: Record<string, unknown> = {}) {
  return mount(DockerResourceList, {
    props: {
      t,
      kind: "images",
      rows: [image],
      total: 1,
      query: "",
      loading: false,
      available: true,
      needsSudo: false,
      error: "",
      actionError: "",
      busyKey: "",
      selectedKey: "",
      ...extra,
    },
  });
}

describe("DockerResourceList", () => {
  it("renders image rows with tags, short id and size", () => {
    const wrapper = mountList();
    const table = wrapper.find('[data-test="docker-images-table"]');
    expect(table.exists()).toBe(true);
    expect(table.text()).toContain("nginx:1.27, nginx:latest");
    expect(table.text()).toContain("1a2b3c4d5e6f");
    expect(table.text()).toContain("142MB");
    wrapper.unmount();
  });

  it("emits select and remove from a row", async () => {
    const wrapper = mountList();
    const row = wrapper.find('[data-test="docker-images-table"] tbody tr');
    await row.trigger("click");
    expect(wrapper.emitted("select")).toEqual([[image]]);
    await wrapper.find(".docker-resource-remove").trigger("click");
    expect(wrapper.emitted("remove")).toEqual([[image]]);
    wrapper.unmount();
  });

  it("emits details for image, volume and network rows", async () => {
    const cases = [
      ["images", image],
      ["volumes", volume],
      ["networks", network],
    ] as const;
    for (const [kind, row] of cases) {
      const wrapper = mountList({ kind, rows: [row], total: 1 });
      await wrapper.find('[data-test="docker-resource-details"]').trigger("click");
      expect(wrapper.emitted("details")).toEqual([[row]]);
      wrapper.unmount();
    }
  });

  it("marks the selected row and disables the busy row action", () => {
    const wrapper = mountList({ selectedKey: image.id, busyKey: image.id });
    const row = wrapper.find('[data-test="docker-images-table"] tbody tr');
    expect(row.classes()).toContain("is-selected");
    expect(row.attributes("aria-selected")).toBe("true");
    expect(wrapper.find(".docker-resource-remove").attributes("disabled")).toBeDefined();
    wrapper.unmount();
  });

  it("renders volume and network columns", () => {
    const volumes = mountList({ kind: "volumes", rows: [volume], total: 1 });
    expect(volumes.find('[data-test="docker-volumes-table"]').text()).toContain("pgdata");
    expect(volumes.text()).toContain("/var/lib/docker/volumes/pgdata/_data");
    volumes.unmount();

    const networks = mountList({ kind: "networks", rows: [network], total: 1 });
    expect(networks.find('[data-test="docker-networks-table"]').text()).toContain("app-net");
    expect(networks.find('[data-test="docker-networks-table"]').text()).toContain("✓");
    networks.unmount();
  });

  it("shows kind-specific empty and no-match states", () => {
    const empty = mountList({ rows: [], total: 0 });
    expect(empty.find('[data-test="docker-resource-empty"]').text()).toContain("docker.imagesEmptyTitle");
    empty.unmount();

    const noMatch = mountList({ rows: [], total: 4, query: "redis" });
    expect(noMatch.find('[data-test="docker-resource-empty"]').text()).toContain("docker.resourceNoMatch");
    noMatch.unmount();
  });

  it("shows the unavailable hint with the sudo verdict", () => {
    const wrapper = mountList({ rows: [], total: 0, available: false, needsSudo: true });
    expect(wrapper.text()).toContain("docker.unavailableTitle");
    expect(wrapper.text()).toContain("docker.unavailableSudo");
    wrapper.unmount();
  });

  it("exposes image pull/tag/history actions only for images", async () => {
    const images = mountList();
    await images.find('[data-test="docker-image-pull-open"]').trigger("click");
    await images.find('[data-test="docker-image-tag"]').trigger("click");
    await images.find('[data-test="docker-image-history"]').trigger("click");
    expect(images.emitted("pull")).toEqual([[]]);
    expect(images.emitted("tag")).toEqual([[image]]);
    expect(images.emitted("history")).toEqual([[image]]);
    images.unmount();

    const volumes = mountList({ kind: "volumes", rows: [volume], total: 1 });
    expect(volumes.find('[data-test="docker-image-pull-open"]').exists()).toBe(false);
    expect(volumes.find('[data-test="docker-image-tag"]').exists()).toBe(false);
    volumes.unmount();
  });

  it("emits push and export for a tagged image row", async () => {
    const wrapper = mountList();
    await wrapper.find('[data-test="docker-image-push"]').trigger("click");
    await wrapper.find('[data-test="docker-image-export"]').trigger("click");
    expect(wrapper.emitted("push")).toEqual([[image]]);
    expect(wrapper.emitted("exportImage")).toEqual([[image]]);
    wrapper.unmount();
  });

  it("disables push for an untagged image", async () => {
    const untagged: DockerImageRow = {
      ...image,
      repoTags: [],
      repoDigests: ["sha256:1a2b3c4d5e6f7081"],
    };
    const wrapper = mountList({ rows: [untagged], total: 1 });
    expect(
      wrapper.find<HTMLButtonElement>('[data-test="docker-image-push"]').attributes("disabled"),
    ).toBeDefined();
    expect(wrapper.find('[data-test="docker-image-export"]').exists()).toBe(true);
    wrapper.unmount();
  });

  it("opens the per-tag menu and emits untag with the chosen reference", async () => {
    const wrapper = mountList();
    await wrapper.find('[data-test="docker-image-untag-open"]').trigger("click");
    expect(wrapper.find(".docker-tag-menu").exists()).toBe(true);
    await wrapper.find('[data-test="docker-image-untag-nginx:1.27"]').trigger("click");
    expect(wrapper.emitted("untag")).toEqual([[image, "nginx:1.27"]]);
    expect(wrapper.find(".docker-tag-menu").exists()).toBe(false);
    wrapper.unmount();
  });

  it("toggles the per-tag menu closed on a second click", async () => {
    const wrapper = mountList();
    const toggle = wrapper.find('[data-test="docker-image-untag-open"]');
    await toggle.trigger("click");
    await toggle.trigger("click");
    expect(wrapper.find(".docker-tag-menu").exists()).toBe(false);
    expect(wrapper.emitted("untag")).toBeUndefined();
    wrapper.unmount();
  });

  it("offers creation only on the volume and network views", async () => {
    const images = mountList();
    expect(images.find('[data-test="docker-resource-create-open"]').exists()).toBe(false);
    images.unmount();

    for (const [kind, row] of [
      ["volumes", volume],
      ["networks", network],
    ] as const) {
      const wrapper = mountList({ kind, rows: [row], total: 1 });
      const button = wrapper.find('[data-test="docker-resource-create-open"]');
      expect(button.exists()).toBe(true);
      await button.trigger("click");
      expect(wrapper.emitted("create")).toEqual([[]]);
      expect(wrapper.find('[data-test="docker-image-untag-open"]').exists()).toBe(false);
      wrapper.unmount();
    }
  });

  it("forwards search input and clears it", async () => {
    const wrapper = mountList({ query: "nginx" });
    const input = wrapper.find('[data-test="docker-resource-search"]');
    await input.setValue("redis");
    expect(wrapper.emitted("update:query")).toEqual([["redis"]]);
    await wrapper.find(".docker-search-clear").trigger("click");
    expect(wrapper.emitted("update:query")).toEqual([["redis"], [""]]);
    wrapper.unmount();
  });
});
