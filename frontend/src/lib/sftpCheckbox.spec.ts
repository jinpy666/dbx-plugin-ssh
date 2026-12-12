import { describe, expect, it } from "vitest";
import { masterCheckState, toggleMasterSelection, toggleSelectedUri } from "./sftpCheckbox";

// issue #360 续作：SFTP 文件列表复选框多选纯计算。行级 toggle、表头三态与
// 表头点击的集合运算，与 DOM/虚拟窗口解耦；口径与框选（sftpMarquee）一致：
// 只作用于调用方给定的可见条目集合。

describe("toggleSelectedUri", () => {
  it("appends an unselected uri, preserving order", () => {
    expect(toggleSelectedUri(["a"], "b")).toEqual(["a", "b"]);
    expect(toggleSelectedUri([], "a")).toEqual(["a"]);
  });

  it("removes a selected uri without touching the rest", () => {
    expect(toggleSelectedUri(["a", "b", "c"], "b")).toEqual(["a", "c"]);
    expect(toggleSelectedUri(["b"], "b")).toEqual([]);
  });
});

describe("masterCheckState", () => {
  it("is none on an empty list or empty selection", () => {
    expect(masterCheckState(0, 5)).toBe("none");
    expect(masterCheckState(0, 0)).toBe("none");
  });

  it("is all when every visible entry is selected", () => {
    expect(masterCheckState(5, 5)).toBe("all");
    // 超出可见数的残留选中不破坏全选态。
    expect(masterCheckState(7, 5)).toBe("all");
  });

  it("is some in between", () => {
    expect(masterCheckState(1, 5)).toBe("some");
    expect(masterCheckState(4, 5)).toBe("some");
  });
});

describe("toggleMasterSelection", () => {
  it("selects all visible entries not already selected", () => {
    expect(toggleMasterSelection([], ["a", "b"])).toEqual(["a", "b"]);
    expect(toggleMasterSelection(["a"], ["a", "b", "c"])).toEqual(["a", "b", "c"]);
  });

  it("clears the selection when every visible entry is already selected", () => {
    expect(toggleMasterSelection(["a", "b"], ["a", "b"])).toEqual([]);
    // 只清可见条目：不可见残留不误删（防御性，导航后选择应已清空）。
    expect(toggleMasterSelection(["a", "b", "x"], ["a", "b"])).toEqual(["x"]);
  });

  it("is a no-op on an empty list", () => {
    expect(toggleMasterSelection(["a"], [])).toEqual(["a"]);
  });
});
