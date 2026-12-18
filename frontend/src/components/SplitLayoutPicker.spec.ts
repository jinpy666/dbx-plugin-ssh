// @vitest-environment happy-dom
import { afterEach, describe, expect, it } from "vitest";
import { mount } from "@vue/test-utils";
import SplitLayoutPicker from "./SplitLayoutPicker.vue";

const t = (key: string, values?: Record<string, string | number>) =>
  values ? `${key}:${Object.values(values).join(",")}` : key;

function mountPicker(maxTotal = 20) {
  return mount(SplitLayoutPicker, { props: { maxTotal, t } });
}

function cellAt(wrapper: ReturnType<typeof mountPicker>, row: number, col: number) {
  return wrapper.findAll(".split-layout-picker-cell")[(row - 1) * 5 + (col - 1)];
}

function hint(wrapper: ReturnType<typeof mountPicker>): string {
  return wrapper.find(".split-layout-preview-hint").text();
}

describe("SplitLayoutPicker", () => {
  afterEach(() => {
    document.body.innerHTML = "";
  });

  it("renders a 5 × 4 matrix of cells", () => {
    const wrapper = mountPicker();
    expect(wrapper.findAll(".split-layout-picker-cell")).toHaveLength(20);
    expect(wrapper.findAll(".split-layout-picker-cell.in-region")).toHaveLength(1);
  });

  it("counts the hovered rectangle as total panes including the main pane", async () => {
    const wrapper = mountPicker();
    await cellAt(wrapper, 1, 2).trigger("mouseenter");
    expect(wrapper.findAll(".in-region")).toHaveLength(2);
    expect(hint(wrapper)).toContain("splitPaneLayoutHint:2");
    // 宽矩形 = 左右并排，提示里要写清楚，避免用户再被方向搞反。
    expect(hint(wrapper)).toContain("splitPaneDirectionRight");
    expect(wrapper.find(".is-end").element).toBe(cellAt(wrapper, 1, 2).element);
  });

  it("labels a tall rectangle as stacked panes", async () => {
    const wrapper = mountPicker();
    await cellAt(wrapper, 2, 1).trigger("mouseenter");
    expect(hint(wrapper)).toContain("splitPaneLayoutHint:2");
    expect(hint(wrapper)).toContain("splitPaneDirectionBottom");
  });

  it("emits the rectangle on click, so the parent adds count - 1 panes", async () => {
    const wrapper = mountPicker();
    await cellAt(wrapper, 2, 3).trigger("mouseenter");
    await cellAt(wrapper, 2, 3).trigger("click");
    expect(wrapper.emitted("create")).toEqual([[2, 3]]);
  });

  it("ignores a click on the single main-pane cell", async () => {
    const wrapper = mountPicker();
    await cellAt(wrapper, 1, 1).trigger("click");
    expect(wrapper.emitted("create")).toBeUndefined();
  });

  it("clamps the total to maxTotal and flags it as clamped", async () => {
    const wrapper = mountPicker(3);
    await cellAt(wrapper, 1, 5).trigger("mouseenter");
    expect(hint(wrapper)).toContain("splitPaneLayoutHint:3");
    expect(wrapper.find(".split-layout-preview-hint").classes()).toContain("is-clamped");
    await cellAt(wrapper, 1, 5).trigger("click");
    // 5 格超出上限 3：父级收到原始矩形，自行按配额截断成 2 个新窗格。
    expect(wrapper.emitted("create")).toEqual([[1, 5]]);
  });
});
