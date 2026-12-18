import { describe, expect, it } from "vitest";
import { planSplitLayout, tileGeometry } from "./splitLayout";

describe("planSplitLayout", () => {
  it("maps a wide rectangle to side-by-side panes (column direction)", () => {
    const plan = planSplitLayout(1, 2, 20);
    expect(plan).toMatchObject({ direction: "column", count: 1, columns: 2, total: 2 });
  });

  it("maps a tall rectangle to stacked panes (row direction)", () => {
    const plan = planSplitLayout(2, 1, 20);
    expect(plan).toMatchObject({ direction: "row", count: 1, columns: 1, total: 2 });
  });

  it("treats a square rectangle as a column grid", () => {
    const plan = planSplitLayout(2, 2, 20);
    expect(plan).toMatchObject({ direction: "column", count: 3, columns: 2, total: 4 });
  });

  it("keeps the rectangle width as the grid column count", () => {
    expect(planSplitLayout(3, 2, 20)).toMatchObject({ direction: "row", count: 5, columns: 1 });
    expect(planSplitLayout(2, 3, 20)).toMatchObject({ direction: "column", count: 5, columns: 3 });
  });

  it("counts the main pane inside the selection", () => {
    expect(planSplitLayout(1, 1, 20)).toMatchObject({ count: 0, total: 1 });
  });

  it("clamps the total to the remaining quota", () => {
    expect(planSplitLayout(4, 5, 4)).toMatchObject({ count: 3, total: 4 });
    expect(planSplitLayout(4, 5, 1)).toMatchObject({ count: 0, total: 1 });
  });

  it("caps grid columns at four", () => {
    expect(planSplitLayout(2, 5, 20).columns).toBe(4);
  });
});

describe("tileGeometry", () => {
  it("lays a 2 × 2 tile as an even 田 grid with the main pane top-left", () => {
    expect(tileGeometry(2, 3)).toEqual({
      columns: 2,
      rows: 2,
      mainRightPercent: 50,
      mainBottomPercent: 50,
    });
  });

  it("grows rows so the main pane plus every secondary pane fits", () => {
    expect(tileGeometry(2, 6)).toMatchObject({ columns: 2, rows: 4, mainBottomPercent: 75 });
    expect(tileGeometry(3, 5)).toMatchObject({ columns: 3, rows: 2 });
  });

  it("keeps at least one row and caps columns at five", () => {
    expect(tileGeometry(2, 0)).toMatchObject({ rows: 1 });
    expect(tileGeometry(3, 2)).toMatchObject({ columns: 3, rows: 1 });
    expect(tileGeometry(9, 4)).toMatchObject({ columns: 5 });
  });
});
