// 本地对账纯函数的行为测试：列表/选中集合/侧栏树三处按 deleted 路径同步
// 摘除；段边界判定保证 `/ab` 不因 `/a` 被删而消失（零重列对账的根基）。
import { describe, expect, it } from "vitest";
import {
  isPathAtOrUnder,
  pruneDeletedEntries,
  pruneDeletedUris,
  pruneTreePaths,
} from "./sftpDeleteReconcile";
import { createTreeRoot, findTreeNode } from "./sftpDirTree";

const pathFromUri = (uri: string) => uri.replace(/^sftp:/, "");

const entry = (path: string, kind = "file") => ({
  name: path.slice(path.lastIndexOf("/") + 1),
  uri: `sftp:${path}`,
  kind,
});

describe("isPathAtOrUnder", () => {
  it("path equals base matches", () => {
    expect(isPathAtOrUnder("/a", "/a")).toBe(true);
  });

  it("child under base matches at segment boundary", () => {
    expect(isPathAtOrUnder("/a/b", "/a")).toBe(true);
    expect(isPathAtOrUnder("/a/b/c", "/a")).toBe(true);
  });

  it("sibling prefix does not match", () => {
    // 回归：`/ab` 不是 `/a` 的后代——删除 /a 不得连带 /ab。
    expect(isPathAtOrUnder("/ab", "/a")).toBe(false);
    expect(isPathAtOrUnder("/a-b/c", "/a")).toBe(false);
  });

  it("base root covers all absolute paths", () => {
    expect(isPathAtOrUnder("/anything", "/")).toBe(true);
  });

  it("deeper base never matches shallower path", () => {
    expect(isPathAtOrUnder("/a", "/a/b")).toBe(false);
  });
});

describe("pruneDeletedEntries", () => {
  it("removes exact matches and keeps order of survivors", () => {
    const entries = [entry("/home/b.txt"), entry("/home/a.txt"), entry("/home/c.txt")];
    const { kept, removedUris } = pruneDeletedEntries(
      entries,
      ["/home/a.txt"],
      pathFromUri,
    );
    expect(kept.map((item) => item.name)).toEqual(["b.txt", "c.txt"]);
    expect(removedUris).toEqual(["sftp:/home/a.txt"]);
  });

  it("removes entries under a deleted directory", () => {
    const entries = [entry("/proj"), entry("/proj/src", "directory"), entry("/other")];
    const { kept, removedUris } = pruneDeletedEntries(entries, ["/proj"], pathFromUri);
    expect(kept.map((item) => item.uri)).toEqual(["sftp:/other"]);
    expect(removedUris).toEqual(["sftp:/proj", "sftp:/proj/src"]);
  });

  it("keeps sibling prefix entries untouched", () => {
    const entries = [entry("/ab")];
    const { kept, removedUris } = pruneDeletedEntries(entries, ["/a"], pathFromUri);
    expect(kept).toHaveLength(1);
    expect(removedUris).toEqual([]);
  });

  it("empty deletedPaths removes nothing", () => {
    const entries = [entry("/a")];
    const { kept, removedUris } = pruneDeletedEntries(entries, [], pathFromUri);
    expect(kept).toHaveLength(1);
    expect(removedUris).toEqual([]);
  });
});

describe("pruneDeletedUris", () => {
  it("drops removed uris keeping original order", () => {
    const selected = ["sftp:/a", "sftp:/b", "sftp:/c"];
    expect(pruneDeletedUris(selected, ["sftp:/b"])).toEqual(["sftp:/a", "sftp:/c"]);
  });

  it("empty removals returns unchanged selection", () => {
    const selected = ["sftp:/a"];
    expect(pruneDeletedUris(selected, [])).toEqual(selected);
  });
});

describe("pruneTreePaths", () => {
  const tree = () => {
    const root = createTreeRoot("/", "/");
    const proj = createTreeRoot("/proj", "proj");
    const src = createTreeRoot("/proj/src", "src");
    const deep = createTreeRoot("/proj/src/deep", "deep");
    const ab = createTreeRoot("/ab", "ab");
    root.children.push(proj, ab);
    proj.children.push(src);
    src.children.push(deep);
    return root;
  };

  it("removes subtree under deleted path and reports node count", () => {
    const root = tree();
    const removed = pruneTreePaths(root, ["/proj"]);
    // /proj + /proj/src + /proj/src/deep = 3；兄弟 /ab 不动。
    expect(removed).toBe(3);
    expect(findTreeNode(root, "/proj")).toBeNull();
    expect(findTreeNode(root, "/ab")?.path).toBe("/ab");
  });

  it("root itself is never pruned", () => {
    const root = tree();
    expect(pruneTreePaths(root, ["/"])).toBe(0);
    expect(findTreeNode(root, "/proj")?.path).toBe("/proj");
  });

  it("mixed list containing root only prunes the non-root paths", () => {
    const root = tree();
    expect(pruneTreePaths(root, ["/", "/proj/src"])).toBe(2);
    expect(findTreeNode(root, "/proj")?.path).toBe("/proj");
    expect(findTreeNode(root, "/proj/src")).toBeNull();
  });

  it("empty deletedPaths prunes nothing", () => {
    const root = tree();
    expect(pruneTreePaths(root, [])).toBe(0);
  });
});
