import { describe, expect, it } from "vitest";
import { invertSelectionUris, marqueeRowRange, mergeMarqueeSelection } from "./sftpMarquee";

// issue #360：SFTP 面板框选（marquee）纯计算。几何层只关心「内容坐标带 → 行区间」，
// 与 DOM/虚拟窗口解耦：行 i 的内容区间 = [headerHeight + i*rowHeight, headerHeight + (i+1)*rowHeight)，
// 虚拟滚动的 spacer 与窗口无关（padTop 恰好抵消，见 virtualWindow/computeWindow）。

describe("marqueeRowRange", () => {
  // 5 行、表头 28px、行高 44px：行区间 [28,248)。
  const geometry = { headerHeight: 28, rowHeight: 44, total: 5 };

  it("returns null for an empty list", () => {
    expect(marqueeRowRange({ headerHeight: 28, rowHeight: 44, total: 0 }, 0, 300)).toBeNull();
  });

  it("returns null when the band never leaves the header", () => {
    expect(marqueeRowRange(geometry, 0, 24)).toBeNull();
    expect(marqueeRowRange(geometry, 0, 28)).toBeNull();
  });

  it("returns null below the last row", () => {
    expect(marqueeRowRange(geometry, 248, 400)).toBeNull();
  });

  it("hits the single row covered by the band", () => {
    expect(marqueeRowRange(geometry, 28, 72)).toEqual({ start: 0, end: 0 });
    expect(marqueeRowRange(geometry, 160, 204)).toEqual({ start: 3, end: 3 });
    // 行内中段起止（不贴边）
    expect(marqueeRowRange(geometry, 30, 70)).toEqual({ start: 0, end: 0 });
  });

  it("covers a multi-row band including partial edge rows", () => {
    expect(marqueeRowRange(geometry, 40, 200)).toEqual({ start: 0, end: 3 });
    expect(marqueeRowRange(geometry, 60, 240)).toEqual({ start: 0, end: 4 });
  });

  it("clamps to the list on both ends", () => {
    expect(marqueeRowRange(geometry, -80, 1000)).toEqual({ start: 0, end: 4 });
    expect(marqueeRowRange(geometry, 100, 1000)).toEqual({ start: 1, end: 4 });
  });

  it("counts a band that only dips past a row boundary", () => {
    // 框 [203, 204.5)：只探入行 4（起点在行 3 内）
    expect(marqueeRowRange(geometry, 203, 204.5)).toEqual({ start: 3, end: 4 });
  });
});

describe("mergeMarqueeSelection", () => {
  it("replace mode keeps the band rows only", () => {
    expect(mergeMarqueeSelection(["a", "b"], ["c"], false)).toEqual(["c"]);
    expect(mergeMarqueeSelection(["a"], [], false)).toEqual([]);
  });

  it("additive mode unions baseline first without duplicates", () => {
    expect(mergeMarqueeSelection(["a", "b"], ["b", "c"], true)).toEqual(["a", "b", "c"]);
    expect(mergeMarqueeSelection(["a"], [], true)).toEqual(["a"]);
  });
});

describe("invertSelectionUris", () => {
  it("keeps only visible rows outside the selection, in visible order", () => {
    expect(invertSelectionUris(["b"], ["a", "b", "c"])).toEqual(["a", "c"]);
    expect(invertSelectionUris([], ["a", "b"])).toEqual(["a", "b"]);
    expect(invertSelectionUris(["a", "b", "c"], ["a", "b", "c"])).toEqual([]);
  });

  it("drops stale uris that are no longer visible", () => {
    expect(invertSelectionUris(["x", "a"], ["a", "b", "c"])).toEqual(["b", "c"]);
  });
});
