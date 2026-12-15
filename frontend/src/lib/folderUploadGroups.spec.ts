// 顶层分组（folderUploadGroups）单测：一批路径列表 → 每个顶层文件夹一组
// （组内保持出现顺序）、散文件（无目录段）单列；根名归一/安全校验、改名后
// 的根路径重写与覆盖目标拼接。

import { describe, expect, it } from "vitest";
import { folderOverwriteTarget, folderUploadRootPath, folderUploadRootPaths, groupFolderUploadByRoot, rewriteRootPath } from "./folderUploadGroups";

function file(relativePath: string, size = 3) {
  return { name: relativePath.split("/").pop() ?? relativePath, relativePath, size };
}

describe("folderUploadRootPath", () => {
  it("returns the top-level segment for folder members", () => {
    expect(folderUploadRootPath("photos/a/b.txt")).toBe("photos");
    expect(folderUploadRootPath("docs/readme.md")).toBe("docs");
  });

  it("returns undefined for bare files (no directory segment)", () => {
    expect(folderUploadRootPath("notes.txt")).toBeUndefined();
  });

  it("rejects unsafe roots instead of treating them as folders", () => {
    // `..` 栈空即忽略（归一结果永远落在 base 内），逃逸段不产生根；
    // 归一后的产物只会是单段安全根，裸文件（无目录段）返回 undefined。
    expect(folderUploadRootPath("../escape.txt/x")).toBe("escape.txt");
    expect(folderUploadRootPath("notes.txt")).toBeUndefined();
  });
});

describe("folderUploadRootPaths", () => {
  it("extracts deduplicated roots in deterministic order", () => {
    expect(folderUploadRootPaths([file("b/1"), file("a/2"), file("b/3")])).toEqual(["a", "b"]);
  });

  it("returns no roots for a pure-file batch", () => {
    expect(folderUploadRootPaths([file("x"), file("y")])).toEqual([]);
  });
});

describe("groupFolderUploadByRoot", () => {
  it("assigns each folder member to its top-level group and keeps order", () => {
    const { groups, bareFiles } = groupFolderUploadByRoot([file("p/1.txt"), file("q/2.txt"), file("p/3.txt")]);
    expect(groups.map((group) => group.root)).toEqual(["p", "q"]);
    expect(groups[0]!.files.map((entry) => entry.relativePath)).toEqual(["p/1.txt", "p/3.txt"]);
    expect(groups[1]!.files.map((entry) => entry.relativePath)).toEqual(["q/2.txt"]);
    expect(bareFiles).toEqual([]);
  });

  it("routes bare files separately so mixed drops never enter the archive lane", () => {
    const { groups, bareFiles } = groupFolderUploadByRoot([file("p/1.txt"), file("loose.txt"), file("other.bin")]);
    expect(groups.map((group) => group.root)).toEqual(["p"]);
    expect(bareFiles.map((entry) => entry.relativePath)).toEqual(["loose.txt", "other.bin"]);
  });

  it("groups same-named members of different directories by their own root", () => {
    const { groups } = groupFolderUploadByRoot([file("a/x.txt"), file("b/x.txt"), file("a/sub/x.txt")]);
    expect(groups.map((group) => group.root)).toEqual(["a", "b"]);
    expect(groups[0]!.files.map((entry) => entry.relativePath)).toEqual(["a/x.txt", "a/sub/x.txt"]);
    expect(groups[1]!.files.map((entry) => entry.relativePath)).toEqual(["b/x.txt"]);
  });

  it("handles nested selection under one root", () => {
    const { groups, bareFiles } = groupFolderUploadByRoot([file("root/sub/deep/f.txt"), file("root/g.txt")]);
    expect(groups.map((group) => group.root)).toEqual(["root"]);
    expect(groups[0]!.files).toHaveLength(2);
    expect(bareFiles).toEqual([]);
  });

  it("keeps a pure-file batch out of the groups entirely", () => {
    const { groups, bareFiles } = groupFolderUploadByRoot([file("a"), file("b")]);
    expect(groups).toEqual([]);
    expect(bareFiles.map((entry) => entry.relativePath)).toEqual(["a", "b"]);
  });
});

describe("rewriteRootPath", () => {
  it("replaces only the first segment for renamed roots", () => {
    expect(rewriteRootPath("photos/a/b.txt", new Map([["photos", "photos (1)"]]))).toBe("photos (1)/a/b.txt");
  });

  it("handles backslashes, duplicate slashes and trailing slashes via shared normalization", () => {
    const renamed = new Map([["photos", "photos (1)"]]);
    expect(rewriteRootPath("photos\\a\\b.txt", renamed)).toBe("photos (1)/a/b.txt");
    expect(rewriteRootPath("photos//a/b.txt", renamed)).toBe("photos (1)/a/b.txt");
    expect(rewriteRootPath("photos/a/b.txt/", renamed)).toBe("photos (1)/a/b.txt");
    expect(folderUploadRootPath("photos\\a\\b.txt")).toBe("photos");
  });

  it("leaves bare files, empty/blank names and unknown roots untouched", () => {
    const renamed = new Map([["photos", "photos (1)"]]);
    expect(rewriteRootPath("notes.txt", renamed)).toBe("notes.txt");
    expect(rewriteRootPath("other/x", renamed)).toBe("other/x");
    expect(rewriteRootPath("   /a.txt", renamed)).toBe("   /a.txt");
    expect(rewriteRootPath("photos/", renamed)).toBe("photos/");
    expect(folderUploadRootPath("   /a.txt")).toBeUndefined();
    expect(folderUploadRootPath("/a.txt")).toBeUndefined();
  });
});

describe("folderOverwriteTarget", () => {
  const joinRemote = (parent: string, name: string) => `${parent}/${name}`;

  it("joins the base directory with the root", () => {
    expect(folderOverwriteTarget("/srv", "photos", joinRemote)).toBe("/srv/photos");
  });

  it("returns an empty target for unsafe roots (caller must skip)", () => {
    expect(folderOverwriteTarget("/srv", "..", joinRemote)).toBe("");
    expect(folderOverwriteTarget("/srv", "", joinRemote)).toBe("");
    expect(folderOverwriteTarget("/srv", "   ", joinRemote)).toBe("");
    expect(folderOverwriteTarget("/srv", " photos ", joinRemote)).toBe("");
    expect(folderOverwriteTarget("/srv", "a/b", joinRemote)).toBe("");
  });
});
