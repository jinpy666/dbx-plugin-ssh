import { describe, expect, it } from "vitest";
import {
  detectRemoteConflict,
  dropWatch,
  enqueueWatchModified,
  hasRemoteBaseline,
  popWatchModified,
  registerWatch,
  updateWatchBaseline,
  watchName,
  type ExternalWatchEntry,
  type ModifiedPrompt,
  type WatchRegistry,
} from "./watchEdits";

const entry = (watchId: string, name: string, remotePath: string) => ({ watchId, name, remotePath });

describe("registerWatch", () => {
  it("keeps multiple parallel watches in one registry", () => {
    let watches: WatchRegistry = {};
    watches = registerWatch(watches, entry("w-1", "a.txt", "/remote/a.txt"));
    watches = registerWatch(watches, entry("w-2", "b.txt", "/remote/b.txt"));
    expect(Object.keys(watches).sort()).toEqual(["w-1", "w-2"]);
    expect(watches["w-1"].name).toBe("a.txt");
    expect(watches["w-2"].remotePath).toBe("/remote/b.txt");
  });

  it("keeps every copy of the same remote path alive", () => {
    let watches: WatchRegistry = {};
    watches = registerWatch(watches, entry("w-1", "a.txt", "/remote/a.txt"));
    watches = registerWatch(watches, entry("w-2", "b.txt", "/remote/b.txt"));
    // 重新打开 a.txt：新副本落新的时间戳目录、拿到新的 watchId；旧副本的
    // watcher 依然存活，它的保存同样要回传（按 remotePath 顶替会静默丢事件）。
    watches = registerWatch(watches, entry("w-3", "a.txt", "/remote/a.txt"));
    expect(watches["w-1"]).toBeDefined();
    expect(watches["w-2"]).toBeDefined();
    expect(watches["w-3"].name).toBe("a.txt");
  });

  it("ignores incomplete entries", () => {
    let watches: WatchRegistry = {};
    watches = registerWatch(watches, entry("", "a.txt", "/remote/a.txt"));
    watches = registerWatch(watches, entry("w-1", "", "/remote/a.txt"));
    watches = registerWatch(watches, entry("w-1", "a.txt", ""));
    expect(watches).toEqual({});
  });
});

describe("dropWatch", () => {
  it("removes only the given watchId", () => {
    let watches: WatchRegistry = {};
    watches = registerWatch(watches, entry("w-1", "a.txt", "/remote/a.txt"));
    watches = registerWatch(watches, entry("w-2", "b.txt", "/remote/b.txt"));
    watches = dropWatch(watches, "w-1");
    expect(watches["w-1"]).toBeUndefined();
    expect(watches["w-2"].name).toBe("b.txt");
    // 未知 watchId：原样返回（不破坏引用）。
    expect(dropWatch(watches, "w-9")).toBe(watches);
  });
});

describe("watchName", () => {
  it("resolves names from the registry and falls back to empty", () => {
    const watches = registerWatch({}, entry("w-1", "a.txt", "/remote/a.txt"));
    expect(watchName(watches, "w-1")).toBe("a.txt");
    expect(watchName(watches, "w-x")).toBe("");
  });
});

describe("enqueueWatchModified", () => {
  const watches: WatchRegistry = {
    "w-1": entry("w-1", "a.txt", "/remote/a.txt"),
    "w-2": entry("w-2", "b.txt", "/remote/b.txt"),
  };

  it("queues each file's event so prompts never replace each other", () => {
    let queue: ModifiedPrompt[] = [];
    queue = enqueueWatchModified(queue, watches, "w-1");
    queue = enqueueWatchModified(queue, watches, "w-2");
    expect(queue).toEqual([
      { watchId: "w-1", name: "a.txt" },
      { watchId: "w-2", name: "b.txt" },
    ]);
  });

  it("drops unknown watchIds instead of prompting into nothing", () => {
    const queue = enqueueWatchModified([], watches, "w-dead");
    expect(queue).toEqual([]);
  });

  it("deduplicates a repeated save of the same pending file", () => {
    let queue: ModifiedPrompt[] = [];
    queue = enqueueWatchModified(queue, watches, "w-1");
    queue = enqueueWatchModified(queue, watches, "w-1");
    expect(queue).toEqual([{ watchId: "w-1", name: "a.txt" }]);
  });
});

describe("popWatchModified", () => {
  const queue: ModifiedPrompt[] = [
    { watchId: "w-1", name: "a.txt" },
    { watchId: "w-2", name: "b.txt" },
  ];

  it("pops only the head so later prompts survive", () => {
    const next = popWatchModified(queue, "w-1");
    expect(next).toEqual([{ watchId: "w-2", name: "b.txt" }]);
  });

  it("refuses a stale decision whose watchId is not the head", () => {
    // 慢上传的过期回调指向 w-2，队头却是 w-1：队列原样保留。
    expect(popWatchModified(queue, "w-2")).toBeNull();
    expect(popWatchModified([], "w-1")).toBeNull();
  });
});

describe("detectRemoteConflict", () => {
  const watch = (overrides: Partial<ExternalWatchEntry> = {}): ExternalWatchEntry => ({
    watchId: "w-1",
    name: "a.txt",
    remotePath: "/remote/a.txt",
    remoteSize: 100,
    remoteMtime: 1700000000,
    ...overrides,
  });

  it("skips the check when the watch has no remote baseline", () => {
    expect(hasRemoteBaseline(watch({ remoteSize: undefined, remoteMtime: undefined }))).toBe(false);
    expect(detectRemoteConflict(watch({ remoteSize: undefined, remoteMtime: undefined }), null)).toEqual({ kind: "none" });
    expect(hasRemoteBaseline(undefined)).toBe(false);
  });

  it("reports none when size and mtime still match", () => {
    expect(detectRemoteConflict(watch(), { size: 100, modifiedAt: 1700000000 })).toEqual({ kind: "none" });
  });

  it("reports changed when the remote size or mtime differs", () => {
    expect(detectRemoteConflict(watch(), { size: 101, modifiedAt: 1700000000 })).toEqual({
      kind: "changed",
      current: { size: 101, modifiedAt: 1700000000 },
    });
    expect(detectRemoteConflict(watch(), { size: 100, modifiedAt: 1700000123 })).toEqual({
      kind: "changed",
      current: { size: 100, modifiedAt: 1700000123 },
    });
  });

  it("reports missing when the remote stat could not be read", () => {
    expect(detectRemoteConflict(watch(), null)).toEqual({ kind: "missing" });
  });

  it("only compares fields present in the baseline", () => {
    const sizeOnly = watch({ remoteSize: 100, remoteMtime: undefined });
    expect(detectRemoteConflict(sizeOnly, { size: 100, modifiedAt: 999 })).toEqual({ kind: "none" });
    expect(detectRemoteConflict(sizeOnly, { size: 99, modifiedAt: 999 }).kind).toBe("changed");
  });
});

describe("updateWatchBaseline", () => {
  it("replaces and clears the stored baseline without touching other watches", () => {
    let watches = registerWatch({}, { watchId: "w-1", name: "a.txt", remotePath: "/a", remoteSize: 1, remoteMtime: 10 });
    watches = registerWatch(watches, { watchId: "w-2", name: "b.txt", remotePath: "/b" });
    watches = updateWatchBaseline(watches, "w-1", { size: 2, modifiedAt: 20 });
    expect(watches["w-1"].remoteSize).toBe(2);
    expect(watches["w-1"].remoteMtime).toBe(20);
    watches = updateWatchBaseline(watches, "w-1", undefined);
    expect(hasRemoteBaseline(watches["w-1"])).toBe(false);
    expect(watches["w-2"].name).toBe("b.txt");
    expect(updateWatchBaseline(watches, "w-x", { size: 3 })).toBe(watches);
  });
});
