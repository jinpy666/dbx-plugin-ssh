import { describe, expect, it } from "vitest";
import {
  collectClipboardHandleReads,
  scanClipboardHandles,
  type ClipboardFileSystemHandleLike,
  type ClipboardHandleItemLike,
} from "./clipboardEntries";

function fileHandle(name: string, body = "data"): ClipboardFileSystemHandleLike {
  return {
    kind: "file",
    name,
    getFile: async () => new File([body], name),
  };
}

function directoryHandle(name: string, children: ClipboardFileSystemHandleLike[]): ClipboardFileSystemHandleLike {
  return {
    kind: "directory",
    name,
    entries: async function* () {
      for (const child of children) yield [child.name, child] as [string, ClipboardFileSystemHandleLike];
    },
  };
}

function itemOf(handle: ClipboardFileSystemHandleLike | null): ClipboardHandleItemLike {
  return {
    kind: "file",
    getAsFileSystemHandle: async () => handle,
  };
}

describe("collectClipboardHandleReads", () => {
  it("starts handle reads synchronously for file items only", async () => {
    let reads = 0;
    const item: ClipboardHandleItemLike = {
      kind: "file",
      getAsFileSystemHandle: () => {
        reads += 1;
        return Promise.resolve(fileHandle("a.txt"));
      },
    };
    const pending = collectClipboardHandleReads([{ kind: "string" }, item]);
    expect(reads).toBe(1);
    expect(pending).toHaveLength(1);
    await expect(pending?.[0]).resolves.toMatchObject({ kind: "file", name: "a.txt" });
  });

  it("returns null when the environment has no directory-handle API", () => {
    expect(collectClipboardHandleReads([{ kind: "file" }])).toBeNull();
    expect(collectClipboardHandleReads(null)).toBeNull();
    expect(collectClipboardHandleReads(undefined)).toBeNull();
  });

  it("returns an empty list for text-only clipboard data", () => {
    expect(collectClipboardHandleReads([{ kind: "string" }])).toEqual([]);
  });

  it("turns a rejected handle read into null without failing the batch", async () => {
    const pending = collectClipboardHandleReads([
      { kind: "file", getAsFileSystemHandle: () => Promise.reject(new Error("denied")) },
      itemOf(fileHandle("ok.txt")),
    ]);
    await expect(Promise.all(pending ?? [])).resolves.toEqual([null, expect.objectContaining({ name: "ok.txt" })]);
  });
});

describe("scanClipboardHandles", () => {
  it("walks pasted directories and keeps folder-relative paths", async () => {
    const scan = await scanClipboardHandles([
      Promise.resolve(directoryHandle("shots", [
        fileHandle("a.png"),
        directoryHandle("sub", [fileHandle("b.txt")]),
      ])),
      Promise.resolve(fileHandle("note.txt")),
    ]);
    expect(scan.directories).toBe(1);
    expect(scan.entries.map((entry) => entry.relativePath)).toEqual([
      "shots/a.png",
      "shots/sub/b.txt",
      "note.txt",
    ]);
  });

  it("ignores unreadable files and unavailable handles", async () => {
    const broken: ClipboardFileSystemHandleLike = {
      kind: "file",
      name: "bad.bin",
      getFile: async () => {
        throw new Error("gone");
      },
    };
    const scan = await scanClipboardHandles([
      Promise.resolve(broken),
      Promise.resolve(null),
      Promise.resolve(fileHandle("ok.bin")),
    ]);
    expect(scan.entries.map((entry) => entry.relativePath)).toEqual(["ok.bin"]);
  });

  it("reports an empty pasted directory so the folder lane can explain it", async () => {
    const scan = await scanClipboardHandles([Promise.resolve(directoryHandle("empty", []))]);
    expect(scan.directories).toBe(1);
    expect(scan.entries).toEqual([]);
  });
});
