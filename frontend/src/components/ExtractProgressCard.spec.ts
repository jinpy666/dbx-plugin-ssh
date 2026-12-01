// @vitest-environment happy-dom
// ExtractProgressCard：远端解包心跳进度卡——有字节位置时显示百分比与「已读/总」，
// 服务器无 /proc（字节未知）时只显示「进行中（N 秒）」；取消按钮向上抛事件。
import { describe, expect, it } from "vitest";
import { mount } from "@vue/test-utils";
import ExtractProgressCard from "./ExtractProgressCard.vue";
import type { ExtractProgress } from "../composables/useExtractJob";

function mountCard(progress: ExtractProgress, locale = "en") {
  return mount(ExtractProgressCard, { props: { locale, progress } });
}

describe("ExtractProgressCard", () => {
  it("shows percent, byte counts and the extracting phase when the byte position is known", () => {
    const wrapper = mountCard({ execId: "e1", phase: "extracting", doneBytes: 512 * 1024 * 1024, totalBytes: 1024 * 1024 * 1024, elapsedMs: 9000 });
    expect(wrapper.text()).toContain("Extracting on the server");
    expect(wrapper.text()).toContain("50%");
    expect(wrapper.text()).toContain("512.0 MiB / 1.00 GiB");
    expect(wrapper.text()).toContain("Extracting");
    expect(wrapper.find("progress").attributes("value")).toBe("50");
  });

  it("falls back to an indeterminate bar with elapsed seconds when the server exposes no progress", () => {
    const wrapper = mountCard({ execId: "e1", phase: "extracting", totalBytes: 1000, elapsedMs: 12_400 });
    expect(wrapper.find("strong").exists()).toBe(false);
    expect(wrapper.find("progress").attributes("value")).toBeUndefined();
    expect(wrapper.text()).toContain("In progress (12s)");
  });

  it("labels the listing and finalizing phases", () => {
    expect(mountCard({ execId: "e1", phase: "listing", elapsedMs: 0 }).text()).toContain("Checking archive");
    expect(mountCard({ execId: "e1", phase: "finalizing", doneBytes: 10, totalBytes: 10, elapsedMs: 0 }).text()).toContain("Moving into place");
  });

  it("renders localized copy", () => {
    const wrapper = mountCard({ execId: "e1", phase: "extracting", doneBytes: 1, totalBytes: 4, elapsedMs: 0 }, "zh-CN");
    expect(wrapper.text()).toContain("服务器端解包");
    expect(wrapper.text()).toContain("解包中");
  });

  it("emits cancel from the cancel button", async () => {
    const wrapper = mountCard({ execId: "e1", phase: "extracting", doneBytes: 1, totalBytes: 4, elapsedMs: 0 });
    await wrapper.find("button").trigger("click");
    expect(wrapper.emitted("cancel")).toHaveLength(1);
  });
});
