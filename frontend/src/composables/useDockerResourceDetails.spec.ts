// 资源详情数据面：invoke 参数、成功/失败状态与 revision 守卫。
import { describe, expect, it, vi } from "vitest";
import { useDockerResourceDetails } from "./useDockerResourceDetails";

const IMAGE_PAYLOAD = {
  resource: "images",
  id: "sha256:1a2b3c4d5e6f",
  details: { id: "sha256:1a2b3c4d5e6f", size: "142MB", sizeBytes: 142_000_000 },
  usedBy: [],
};
const VOLUME_PAYLOAD = {
  resource: "volumes",
  id: "pgdata",
  details: { name: "pgdata", driver: "local" },
  usedBy: [],
};

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("useDockerResourceDetails", () => {
  it("loads details for the requested resource and reports loading state", async () => {
    let finish!: (value: unknown) => void;
    const invoke = vi.fn(
      () => new Promise((resolve) => {
        finish = resolve;
      }),
    );
    const details = useDockerResourceDetails({
      params: () => ({ target: "local" }),
      invoke,
    });

    const pending = details.openDetails("images", "sha256:1a2b3c4d5e6f", "nginx:1.27");
    expect(details.visible.value).toBe(true);
    expect(details.loading.value).toBe(true);
    expect(details.payload.value).toBeNull();
    expect(invoke).toHaveBeenCalledWith(
      "docker/resources/inspect",
      { target: "local", resource: "images", id: "sha256:1a2b3c4d5e6f" },
      { timeoutMs: 30_000 },
    );

    finish(IMAGE_PAYLOAD);
    await pending;
    expect(details.loading.value).toBe(false);
    expect(details.payload.value?.details.size).toBe("142MB");
    expect(details.error.value).toBe("");
  });

  it("keeps the error and clears loading when inspect fails", async () => {
    const invoke = vi.fn(async () => {
      throw new Error("permission denied");
    });
    const details = useDockerResourceDetails({
      params: () => ({ target: "local" }),
      invoke,
    });
    await details.openDetails("volumes", "pgdata", "pgdata");
    expect(details.loading.value).toBe(false);
    expect(details.payload.value).toBeNull();
    expect(details.error.value).toContain("permission denied");
  });

  it("drops a stale response after a newer request", async () => {
    const first = deferred<unknown>();
    const second = deferred<unknown>();
    const invoke = vi
      .fn()
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);
    const details = useDockerResourceDetails({
      params: () => ({ target: "local" }),
      invoke,
    });

    const stale = details.openDetails("images", "sha256:1a2b3c4d5e6f", "nginx");
    const fresh = details.openDetails("volumes", "pgdata", "pgdata");
    second.resolve(VOLUME_PAYLOAD);
    await fresh;
    expect(details.payload.value?.details.name).toBe("pgdata");

    first.resolve(IMAGE_PAYLOAD);
    await stale;
    expect(details.payload.value?.details.name).toBe("pgdata");
    expect(details.kind.value).toBe("volumes");
  });

  it("close invalidates an in-flight request and hides the dialog", async () => {
    const first = deferred<unknown>();
    const invoke = vi.fn().mockReturnValueOnce(first.promise);
    const details = useDockerResourceDetails({
      params: () => ({ target: "local" }),
      invoke,
    });
    const pending = details.openDetails("images", "sha256:1a2b3c4d5e6f", "nginx");
    details.closeDetails();
    expect(details.visible.value).toBe(false);
    first.resolve(IMAGE_PAYLOAD);
    await pending;
    expect(details.payload.value).toBeNull();
  });
});
