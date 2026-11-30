import { describe, expect, it } from "vitest";
import { useMonitorSelection } from "./useMonitorSelection";

describe("useMonitorSelection", () => {
  it("toggles a single id and keeps click order", () => {
    const selection = useMonitorSelection();
    selection.toggle("b");
    selection.toggle("a");
    expect(selection.selectedIds.value).toEqual(["b", "a"]);
    selection.toggle("b");
    expect(selection.selectedIds.value).toEqual(["a"]);
  });

  it("adds a shift range in visible order", () => {
    const selection = useMonitorSelection();
    selection.setVisibleOrder(["a", "b", "c", "d"]);
    selection.toggle("b");
    selection.toggle("d", { shiftKey: true });
    expect(selection.selectedIds.value).toEqual(["b", "c", "d"]);
  });

  it("supports a reverse shift range", () => {
    const selection = useMonitorSelection();
    selection.setVisibleOrder(["a", "b", "c", "d"]);
    selection.toggle("d");
    selection.toggle("b", { shiftKey: true });
    expect(selection.selectedIds.value).toEqual(["d", "b", "c"]);
  });

  it("does not duplicate ids already selected when extending a range", () => {
    const selection = useMonitorSelection();
    selection.setVisibleOrder(["a", "b", "c", "d"]);
    selection.toggle("a");
    selection.toggle("b");
    selection.toggle("d", { shiftKey: true });
    expect(selection.selectedIds.value).toEqual(["a", "b", "c", "d"]);
  });

  it("selects all visible ids once", () => {
    const selection = useMonitorSelection();
    selection.toggle("b");
    selection.selectAll(["a", "b", "c"]);
    selection.selectAll(["a", "b", "c"]);
    expect(selection.selectedIds.value).toEqual(["b", "a", "c"]);
  });

  it("toggles a whole group", () => {
    const selection = useMonitorSelection();
    selection.toggleAll(["a", "b"]);
    expect(selection.selectedIds.value).toEqual(["a", "b"]);
    selection.toggleAll(["a", "b"]);
    expect(selection.selectedIds.value).toEqual([]);
  });

  it("clears and prunes stale ids", () => {
    const selection = useMonitorSelection();
    selection.setVisibleOrder(["a", "b", "c"]);
    selection.toggle("a");
    selection.toggle("c", { shiftKey: true });
    selection.prune(new Set(["b"]));
    expect(selection.selectedIds.value).toEqual(["b"]);

    selection.clear();
    expect(selection.selectedIds.value).toEqual([]);
    expect(selection.count.value).toBe(0);
  });
});
