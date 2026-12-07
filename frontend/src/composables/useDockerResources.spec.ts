// @vitest-environment happy-dom
// Docker 资源数据面：按 kind 采列表、切 kind 重采、删除成功后重载、失败进 actionError。
import { describe, expect, it, vi } from "vitest";
import { effectScope, nextTick, ref } from "vue";
import { useDockerResources } from "./useDockerResources";
import type { DockerResourceKind } from "../lib/dockerResources";

async function settle(): Promise<void> {
  for (let index = 0; index < 4; index += 1) await Promise.resolve();
  await nextTick();
}

const IMAGE = {
  id: "sha256:1a2b3c4d5e6f7081",
  repoTags: ["nginx:1.27"],
  repoDigests: [],
  createdAt: "2026-01-01",
  size: "142MB",
  sizeBytes: 142_000_000,
};
const VOLUME = { name: "data", driver: "local", scope: "local", mountpoint: "/x" };

function setup(kind: DockerResourceKind = "images") {
  const kindRef = ref<DockerResourceKind>(kind);
  const invoke = vi.fn(async (method: string, params?: Record<string, unknown>) => {
    if (method === "docker/resources/list") {
      const resource = String(params?.resource ?? "");
      return {
        available: true,
        needsSudo: false,
        resource,
        items: resource === "volumes" ? [VOLUME] : [IMAGE],
      };
    }
    if (method === "docker/resources/remove") {
      return { success: true, id: params?.id };
    }
    throw new Error(`unexpected ${method}`);
  });
  const scope = effectScope();
  const api = scope.run(() =>
    useDockerResources({
      kind: () => kindRef.value,
      params: () => ({ target: "local" }),
      enabled: () => true,
      invoke,
    }),
  );
  if (!api) throw new Error("scope did not run");
  return { ...api, kindRef, invoke, scope };
}

describe("useDockerResources", () => {
  it("loads the current kind on mount", async () => {
    const { items, invoke, scope } = setup();
    await settle();
    expect(invoke).toHaveBeenCalledWith(
      "docker/resources/list",
      { target: "local", resource: "images" },
      { timeoutMs: 20_000 },
    );
    expect(items.value).toHaveLength(1);
    scope.stop();
  });

  it("reloads when the kind changes", async () => {
    const { kindRef, items, invoke, scope } = setup();
    await settle();
    kindRef.value = "volumes";
    await settle();
    expect(invoke).toHaveBeenLastCalledWith(
      "docker/resources/list",
      { target: "local", resource: "volumes" },
      { timeoutMs: 20_000 },
    );
    expect(items.value).toEqual([VOLUME]);
    scope.stop();
  });

  it("removes a row and reloads", async () => {
    const { invoke, remove, actionError, busyKey, scope } = setup();
    await settle();
    const ok = await remove(IMAGE);
    await settle();
    expect(ok).toBe(true);
    expect(invoke).toHaveBeenCalledWith(
      "docker/resources/remove",
      { target: "local", resource: "images", id: IMAGE.id },
      { timeoutMs: 40_000 },
    );
    expect(actionError.value).toBe("");
    expect(busyKey.value).toBe("");
    scope.stop();
  });

  it("keeps the list error when the RPC fails", async () => {
    const kindRef = ref<DockerResourceKind>("images");
    const invoke = vi.fn(async () => {
      throw new Error("daemon denied");
    });
    const scope = effectScope();
    const api = scope.run(() =>
      useDockerResources({
        kind: () => kindRef.value,
        params: () => ({ target: "local" }),
        enabled: () => true,
        invoke,
      }),
    );
    if (!api) throw new Error("scope did not run");
    await settle();
    expect(api.error.value).toContain("daemon denied");
    expect(api.available.value).toBeNull();
    scope.stop();
  });

  it("reports removal failures without dropping the list", async () => {
    const kindRef = ref<DockerResourceKind>("images");
    let failRemove = true;
    const invoke = vi.fn(async (method: string) => {
      if (method === "docker/resources/list") {
        return { available: true, needsSudo: false, resource: "images", items: [IMAGE] };
      }
      if (failRemove) throw new Error("image is in use");
      return { success: true };
    });
    const scope = effectScope();
    const api = scope.run(() =>
      useDockerResources({
        kind: () => kindRef.value,
        params: () => ({ target: "local" }),
        enabled: () => true,
        invoke,
      }),
    );
    if (!api) throw new Error("scope did not run");
    await settle();
    const ok = await api.remove(IMAGE);
    expect(ok).toBe(false);
    expect(api.actionError.value).toContain("image is in use");
    expect(api.items.value).toHaveLength(1);
    failRemove = false;
    scope.stop();
  });
});
