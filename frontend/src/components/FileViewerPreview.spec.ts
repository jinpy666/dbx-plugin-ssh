// @vitest-environment happy-dom
// FileViewerPreview 组件测试（自 files 插件移植）：@file-viewer/vue3 以内联
// Mock 替换，断言 props 透传 / 外观主题 / options 覆盖 / URL 所有权 / 事件映射。
import { defineComponent, h, nextTick } from "vue";
import { afterEach, describe, expect, it, vi } from "vitest";
import { mount, type VueWrapper } from "@vue/test-utils";

const { preset, viewerProps } = vi.hoisted(() => ({
  preset: { name: "all-renderers" },
  viewerProps: { current: null as Record<string, unknown> | null },
}));

vi.mock("@file-viewer/vue3", () => ({
  FileViewer: defineComponent({
    name: "MockFileViewer",
    inheritAttrs: false,
    props: ["file", "url", "name", "filename", "type", "size", "options"],
    setup(props: Record<string, unknown>, { emit }) {
      viewerProps.current = props;
      return () => h("div", { "data-test": "file-viewer", ...props, onError: (error: unknown) => emit("error", error), onUnsupported: (error: unknown) => emit("unsupported", error) });
    },
  }),
}));
vi.mock("../lib/filesStudioRenderers", () => ({ filesStudioRenderers: preset }));

import FileViewerPreview from "./FileViewerPreview.vue";

type Source = Blob | File | string;

let wrapper: VueWrapper | undefined;

afterEach(() => {
  wrapper?.unmount();
  wrapper = undefined;
  viewerProps.current = null;
  vi.restoreAllMocks();
});

function mountPreview(source: Source, extra: Record<string, unknown> = {}) {
  wrapper = mount(FileViewerPreview, { props: { source, ...extra } });
  return wrapper;
}

describe("FileViewerPreview", () => {
  it("passes a named File and full preset options for Blob sources", () => {
    const blob = new Blob(["hello"], { type: "text/plain" });
    mountPreview(blob, { fileName: "notes.txt", mime: "text/custom", options: { locale: "zh-CN" } });

    expect(viewerProps.current?.file).toBeInstanceOf(File);
    expect((viewerProps.current?.file as File).name).toBe("notes.txt");
    expect((viewerProps.current?.file as File).type).toBe("text/custom");
    expect(viewerProps.current?.url).toMatch(/^blob:/);
    expect(viewerProps.current?.name).toBe("notes.txt");
    expect(viewerProps.current?.filename).toBe("notes.txt");
    expect(viewerProps.current?.type).toBe("txt");
    expect(viewerProps.current?.size).toBe(blob.size);
    expect(viewerProps.current?.options).toEqual({
      toolbar: false,
      search: { enabled: false },
      theme: "dark",
      ui: { surfaceBackground: "transparent" },
      locale: "zh-CN",
      rendererMode: "replace",
      preset,
    });
  });

  it("follows the host appearance color scheme", () => {
    const light: DbxPluginAppearance = {
      colorScheme: "light",
      colors: {
        background: "#ffffff",
        foreground: "#111111",
        muted: "#f5f5f5",
        mutedForeground: "#666666",
        accent: "#eeeeee",
        accentForeground: "#111111",
        border: "#dddddd",
        destructive: "#ef4444",
      },
      terminal: { fontFamily: "mono", fontSize: 12 },
    };
    mountPreview("https://example.test/a.pdf", { appearance: light });
    expect(viewerProps.current?.options).toMatchObject({ theme: "light" });

    // 无 appearance（未接线时的缺省）：暗色兜底。
    mountPreview("https://example.test/b.pdf");
    expect(viewerProps.current?.options).toMatchObject({ theme: "dark", toolbar: false });
  });

  it("forwards external URLs without revoking them", async () => {
    const revoke = vi.spyOn(URL, "revokeObjectURL");
    const url = "https://example.test/report.pdf";
    const mounted = mountPreview(url, { fileName: "report.pdf", mime: "application/pdf" });

    expect(viewerProps.current).toMatchObject({ url, name: "report.pdf", filename: "report.pdf", type: "pdf" });
    mounted.unmount();
    expect(revoke).not.toHaveBeenCalled();
    wrapper = undefined;
  });

  it("passes normalized file extensions (never raw MIME) to @file-viewer/vue3 type prop", () => {
    // 无后缀文件按已知 MIME 反查扩展名（含 charset 参数）
    mountPreview(new Blob(["%PDF-1.7"]), { fileName: "attachment", mime: "application/pdf" });
    expect(viewerProps.current?.type).toBe("pdf");
    expect((viewerProps.current?.file as File).type).toBe("application/pdf");

    mountPreview(new Blob(["hello"], { type: "text/plain; charset=utf-8" }), { fileName: "README" });
    expect(viewerProps.current?.type).toBe("txt");

    // 未知 MIME 且无后缀时不透传原始 MIME，避免 core 拼出 `.application/x-custom`
    mountPreview(new Blob(["bin"]), { fileName: "opaque", mime: "application/x-custom" });
    expect(viewerProps.current?.type).toBeUndefined();

    // URL 带 query/hash 且无 fileName 时从路径段提取扩展名
    mountPreview("https://example.test/slides.PPTX?token=abc#page=1", {
      mime: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
    });
    expect(viewerProps.current?.type).toBe("pptx");
  });

  it("revokes an internally created URL when source changes and on unmount", async () => {
    const create = vi.spyOn(URL, "createObjectURL").mockReturnValueOnce("blob:first").mockReturnValueOnce("blob:second");
    const revoke = vi.spyOn(URL, "revokeObjectURL");
    const mounted = mountPreview(new Blob(["one"]), { fileName: "one.txt" });
    await nextTick();
    await mounted.setProps({ source: new Blob(["two"]), fileName: "two.txt" });
    expect(create).toHaveBeenCalledTimes(2);
    expect(revoke).toHaveBeenCalledWith("blob:first");
    mounted.unmount();
    expect(revoke).toHaveBeenLastCalledWith("blob:second");
    wrapper = undefined;
  });

  it("maps lifecycle completion and error events to adapter events", async () => {
    const loaded = vi.fn();
    const unloaded = vi.fn();
    const failed = vi.fn();
    const mounted = mountPreview("https://example.test/file.txt", { onLoad: loaded, onUnload: unloaded, onError: failed });
    const child = mounted.findComponent({ name: "MockFileViewer" });
    child.vm.$emit("load-complete", { phase: "load-complete" });
    child.vm.$emit("unload-complete", { phase: "unload-complete" });
    child.vm.$emit("error", new Error("failed"));
    await nextTick();
    expect(loaded).toHaveBeenCalledWith({ phase: "load-complete" });
    expect(unloaded).toHaveBeenCalledWith({ phase: "unload-complete" });
    expect(failed).toHaveBeenCalledWith(expect.any(Error));
  });
});
