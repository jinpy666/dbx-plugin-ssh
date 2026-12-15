// @vitest-environment happy-dom
// TextPreview 组件测试：CodeMirror 以内联最小假实现替换（vi.mock 全部内联在本
// spec，不动生产代码）。覆盖：编辑器挂载与 doc 播种、readOnly/editable 派生、
// 编辑 → change 事件、外部 text 推送与同值短路、editable/appearance 变更重建
// （活编辑保留）、语言扩展命中/未命中/加载失败吞错、shared editorTheme 语法
// 高亮扩展注入（暗色提亮取值）、卸载销毁。
import { beforeEach, describe, expect, it, vi } from "vitest";
import { flushPromises, mount } from "@vue/test-utils";
import TextPreview from "./TextPreview.vue";

// ---- inline fake of the CodeMirror surface used by the component ----
const cm = vi.hoisted(() => {
  interface FakeExtension {
    kind: string;
    value?: boolean;
    listener?: (update: { docChanged: boolean; state: { doc: { toString(): string } } }) => void;
  }
  interface FakeViewConfig {
    parent: HTMLElement;
    state: { doc: string; extensions: FakeExtension[] };
  }
  interface FakeChange {
    from: number;
    to: number;
    insert: string;
  }
  interface FakeTransaction {
    changes?: FakeChange | FakeChange[];
    selection?: { anchor: number; head: number };
    scrollIntoView?: boolean;
    effects?: unknown;
  }
  interface FakeView {
    parent: HTMLElement;
    readonly doc: string;
    // 组件经 view.state.doc / state.selection 读取文档与选区，需镜像该形状。
    readonly state: {
      doc: { toString(): string; readonly length: number };
      selection: { main: { from: number; to: number; head: number; anchor: number } };
    };
    extensions: FakeExtension[];
    editableValue: boolean;
    readOnlyValue: boolean;
    dispatchCount: number;
    dispatches: FakeTransaction[];
    destroyed: boolean;
    dispatch(tr: FakeTransaction): void;
    destroy(): void;
  }

  const views: FakeView[] = [];

  function makeView(config: FakeViewConfig): FakeView {
    const updateListeners = config.state.extensions
      .filter((ext) => ext.kind === "updateListener" && typeof ext.listener === "function")
      .map((ext) => ext.listener as (update: { docChanged: boolean; state: { doc: { toString(): string } } }) => void);
    const docRef = { value: config.state.doc };
    const sel = { anchor: 0, head: 0 };
    // 组件的 updateListener 回调读取 update.state.doc（变更后的文档状态）。
    const notifyChange = () => {
      for (const listener of updateListeners) {
        listener({ docChanged: true, state: { doc: { toString: () => docRef.value } } });
      }
    };
    const view: FakeView = {
      parent: config.parent,
      get doc() {
        return docRef.value;
      },
      get state() {
        return {
          doc: { toString: () => docRef.value, length: docRef.value.length },
          selection: {
            main: {
              anchor: sel.anchor,
              head: sel.head,
              from: Math.min(sel.anchor, sel.head),
              to: Math.max(sel.anchor, sel.head),
            },
          },
        };
      },
      extensions: config.state.extensions,
      editableValue: config.state.extensions.some((ext) => ext.kind === "editable" && ext.value === true),
      readOnlyValue: config.state.extensions.some((ext) => ext.kind === "readOnly" && ext.value === true),
      dispatchCount: 0,
      dispatches: [],
      destroyed: false,
      dispatch(tr) {
        view.dispatches.push(tr);
        if (tr.changes) {
          const changes = Array.isArray(tr.changes) ? [...tr.changes].sort((a, b) => b.from - a.from) : [tr.changes];
          for (const change of changes) {
            docRef.value = docRef.value.slice(0, change.from) + change.insert + docRef.value.slice(change.to);
          }
          view.dispatchCount += 1;
          notifyChange();
        }
        if (tr.selection) {
          sel.anchor = tr.selection.anchor;
          sel.head = tr.selection.head;
        }
      },
      destroy() {
        view.destroyed = true;
      },
    };
    views.push(view);
    return view;
  }

  class FakeEditorView {
    static theme = () => ({ kind: "theme" });
    static decorations = { from: (field: unknown) => ({ kind: "decorations", field }) };
    static editable = { of: (value: boolean) => ({ kind: "editable", value }) };
    static lineWrapping = { kind: "lineWrapping" };
    static updateListener = {
      of: (listener: (update: { docChanged: boolean; state: { doc: { toString(): string } } }) => void) => ({
        kind: "updateListener",
        listener,
      }),
    };
    constructor(config: FakeViewConfig) {
      return makeView(config);
    }
  }

  return { views, makeView, FakeEditorView };
});

vi.mock("codemirror", () => ({ basicSetup: { kind: "basicSetup" } }));

vi.mock("@codemirror/state", () => ({
  EditorState: {
    create: (config: { doc: string; extensions?: unknown[] }) => ({ doc: config.doc, extensions: config.extensions ?? [] }),
    readOnly: { of: (value: boolean) => ({ kind: "readOnly", value }) },
  },
  // 查找高亮装饰：只记录 effect 形状；StateField 的 provide/update 由真实
  // CodeMirror 在浏览器里执行（本 spec 断言组件发出的 effect，而不是装饰渲染）。
  StateEffect: { define: () => ({ of: (value: unknown) => ({ kind: "searchHighlights", value }) }) },
  StateField: { define: (spec: unknown) => ({ kind: "stateField", spec }) },
}));

vi.mock("@codemirror/view", () => ({
  EditorView: cm.FakeEditorView,
  Decoration: {
    none: { kind: "none" },
    mark: (spec: unknown) => ({ kind: "mark", spec, range: (from: number, to: number) => ({ from, to, spec }) }),
    set: (ranges: unknown) => ranges,
  },
}));

// .js 命中语言 → 加载成功；.md 命中但加载失败（吞错路径）；其余不命中。
// HighlightStyle/syntaxHighlighting 为 shared editorTheme 高亮注入的运行时，
// 假实现保留 spec 数据供扩展注入断言。
vi.mock("@codemirror/language", () => ({
  // 内置 StreamLanguage 模式（shell/nginx/tcl/makefile）在测试里保留最小形状。
  StreamLanguage: { define: (parser: unknown) => ({ kind: "streamLanguage", parser }) },
  HighlightStyle: {
    define: (specs: readonly { tag: unknown; color?: string }[]) => ({ kind: "highlightStyle", specs }),
  },
  syntaxHighlighting: (style: unknown) => ({ kind: "syntaxHighlighting", style }),
  LanguageDescription: {
    matchFilename: (_languages: unknown, filename: string) => {
      if (filename.endsWith(".js")) return { load: async () => ({ kind: "languageSupport" }) };
      if (filename.endsWith(".md")) {
        return {
          load: async () => {
            throw new Error("language payload unavailable in tests");
          },
        };
      }
      return undefined;
    },
  },
}));

vi.mock("@codemirror/language-data", () => ({ languages: [{ name: "JavaScript" }] }));

// tags 仅作成员占位（shared editorTheme 按成员名解析，名称即可命中断言）。
vi.mock("@lezer/highlight", () => ({
  tags: new Proxy({}, { get: (_target, name) => ({ name: String(name) }) }),
}));

// ---- fixtures ----
function appearance(scheme: "light" | "dark" = "light"): DbxPluginAppearance {
  return {
    colorScheme: scheme,
    colors: {
      background: "#101010",
      foreground: "#eeeeee",
      muted: "#1a1a1a",
      mutedForeground: "#9a9a9a",
      accent: "#223344",
      accentForeground: "#ffffff",
      border: "#333333",
      destructive: "#ff4444",
    },
    terminal: { fontFamily: "monospace", fontSize: 12 },
  };
}

async function mountPreview(
  props: {
    text?: string;
    fileName?: string;
    appearance?: DbxPluginAppearance;
    editable?: boolean;
    attachTo?: Element;
  } = {},
) {
  const wrapper = mount(TextPreview, {
    props: {
      text: props.text ?? "hello",
      fileName: props.fileName ?? "notes.txt",
      appearance: props.appearance ?? appearance(),
      editable: props.editable,
    },
    attachTo: props.attachTo,
  });
  await flushPromises();
  return wrapper;
}

beforeEach(() => {
  cm.views.length = 0;
});

describe("TextPreview", () => {
  it("creates the editor inside .preview-editor and seeds it with props.text", async () => {
    const wrapper = await mountPreview({ text: "const a = 1;" });
    expect(wrapper.find(".preview-editor").exists()).toBe(true);
    expect(cm.views).toHaveLength(1);
    expect(cm.views[0].doc).toBe("const a = 1;");
    expect(cm.views[0].parent).toBe(wrapper.find(".preview-editor").element);
  });

  it("is read-only by default and becomes editable only with editable=true", async () => {
    await mountPreview();
    expect(cm.views[0].readOnlyValue).toBe(true);
    expect(cm.views[0].editableValue).toBe(false);

    await mountPreview({ editable: true });
    expect(cm.views[1].readOnlyValue).toBe(false);
    expect(cm.views[1].editableValue).toBe(true);
  });

  it("emits change with the full document after each editor edit", async () => {
    const wrapper = await mountPreview({ text: "abc" });
    cm.views[0].dispatch({ changes: { from: 3, to: 3, insert: "def" } });
    expect(wrapper.emitted("change")?.[0]).toEqual(["abcdef"]);
    cm.views[0].dispatch({ changes: { from: 0, to: 3, insert: "XYZ" } });
    expect(wrapper.emitted("change")?.[1]).toEqual(["XYZdef"]);
  });

  it("pushes external text prop changes into the live editor", async () => {
    const wrapper = await mountPreview({ text: "v1" });
    await wrapper.setProps({ text: "v2-longer" });
    expect(cm.views[0].doc).toBe("v2-longer");
    expect(cm.views[0].dispatchCount).toBe(1);
  });

  it("skips the dispatch when the text prop equals the live document", async () => {
    const wrapper = await mountPreview({ text: "same" });
    await wrapper.setProps({ text: "same" });
    expect(cm.views[0].dispatchCount).toBe(0);
  });

  it("re-creates on editable change while keeping live edits and destroying the old view", async () => {
    const wrapper = await mountPreview({ text: "seed" });
    cm.views[0].dispatch({ changes: { from: 4, to: 4, insert: " + edit" } });
    expect(cm.views[0].doc).toBe("seed + edit");

    await wrapper.setProps({ editable: true });
    await flushPromises();
    expect(cm.views).toHaveLength(2);
    expect(cm.views[0].destroyed).toBe(true);
    expect(cm.views[1].doc).toBe("seed + edit");
    expect(cm.views[1].editableValue).toBe(true);
  });

  it("re-creates the editor when the appearance (theme) changes", async () => {
    const wrapper = await mountPreview();
    await wrapper.setProps({ appearance: appearance("dark") });
    await flushPromises();
    expect(cm.views).toHaveLength(2);
    expect(cm.views[0].destroyed).toBe(true);
  });

  it("injects the shared editorTheme highlight extension with brightened dark tokens", async () => {
    // 暗色挂载：basicSetup 之后必须追加 syntaxHighlighting 扩展（覆盖内置浅色
    // defaultHighlightStyle），且关键字取提亮后的调色板值。
    await mountPreview({ fileName: "script.js", appearance: appearance("dark") });
    const highlight = cm.views[0].extensions.find((ext) => ext.kind === "syntaxHighlighting") as
      | { style: { specs: Array<{ tag: { name: string }; color?: string }> } }
      | undefined;
    expect(highlight).toBeDefined();
    const keywordSpec = highlight!.style.specs.find((spec) => spec.tag.name === "keyword");
    expect(keywordSpec?.color).toBe("#4fc1ff");
    // 修饰器组合 tag（函数调用名）同样解析注入
    const functionSpec = highlight!.style.specs.find((spec) => spec.tag.name === "function(variableName)");
    expect(functionSpec?.color).toBe("#d2a8ff");

    // 浅色挂载：关键字回到 Light+ 同源取值
    await mountPreview({ fileName: "script.js" });
    const lightHighlight = cm.views[1].extensions.find((ext) => ext.kind === "syntaxHighlighting") as
      | { style: { specs: Array<{ tag: { name: string }; color?: string }> } }
      | undefined;
    expect(lightHighlight?.style.specs.find((spec) => spec.tag.name === "keyword")?.color).toBe("#0000ff");
  });

  it("adds language support for matched files, swallows loader failures and skips unmatched files", async () => {
    await mountPreview({ fileName: "script.js" });
    expect(cm.views[0].extensions.some((ext) => ext.kind === "languageSupport")).toBe(true);

    // 命中 .md 但 load 抛错 → 组件吞错，不添加 support、不阻断挂载。
    await mountPreview({ fileName: "README.md" });
    expect(cm.views[1].extensions.some((ext) => ext.kind === "languageSupport")).toBe(false);

    await mountPreview({ fileName: "data.txt" });
    expect(cm.views[2].extensions.some((ext) => ext.kind === "languageSupport")).toBe(false);

    // fileName 变更同样触发重建并重新解析语言（3 次挂载 + 本次挂载 + setProps 共 5 个 view）。
    const wrapper = await mountPreview({ fileName: "data.txt" });
    await wrapper.setProps({ fileName: "script.js" });
    await flushPromises();
    expect(cm.views).toHaveLength(5);
    expect(cm.views[4].extensions.some((ext) => ext.kind === "languageSupport")).toBe(true);
  });

  it("uses built-in language modes for shell, nginx, tcl and makefile files", async () => {
    for (const fileName of ["script.sh", "nginx.conf", "build.tcl", "Makefile", ".bashrc"]) {
      const wrapper = await mountPreview({ fileName });
      const view = cm.views.at(-1)!;
      expect(view.extensions.some((ext) => ext.kind === "streamLanguage"), fileName).toBe(true);
      wrapper.unmount();
    }
  });

  it("opens the find bar on Ctrl/Cmd+F and decorates all matches with the active one outlined", async () => {
    const wrapper = await mountPreview({ text: "hello world hello", fileName: "notes.txt" });
    await wrapper.get(".preview-editor").trigger("keydown", { key: "f", ctrlKey: true });
    expect(wrapper.find(".editor-find").exists()).toBe(true);

    const input = wrapper.get(".editor-find .editor-find-input");
    await input.setValue("hello");
    await vi.waitFor(() => expect(wrapper.get(".editor-find-count").text()).toBe("1/2"));

    type FindEffect = { kind: string; value: { matches: Array<{ from: number; to: number }>; active: number } };
    const lastFindEffect = () => {
      const last = cm.views[0].dispatches.at(-1) as { effects?: FindEffect | FindEffect[] } | undefined;
      const effects = Array.isArray(last?.effects) ? last.effects : last?.effects ? [last.effects] : [];
      return effects.find((entry) => entry.kind === "searchHighlights");
    };
    // 命中必须作为装饰 effect 送到编辑器（焦点在查找框时选区不可见）。
    expect(lastFindEffect()?.value.matches).toEqual([{ from: 0, to: 5 }, { from: 12, to: 17 }]);
    expect(lastFindEffect()?.value.active).toBe(0);

    // 首次 Enter 选中当前命中，再次 Enter 跳到下一个命中：当前命中下标与选区同步推进。
    await input.trigger("keydown", { key: "Enter" });
    await vi.waitFor(() => expect(cm.views[0].state.selection.main).toMatchObject({ from: 0, to: 5 }));
    expect(lastFindEffect()?.value.active).toBe(0);
    await input.trigger("keydown", { key: "Enter" });
    await vi.waitFor(() => expect(wrapper.get(".editor-find-count").text()).toBe("2/2"));
    expect(lastFindEffect()?.value.active).toBe(1);
    expect(cm.views[0].state.selection.main).toMatchObject({ from: 12, to: 17 });

    // Esc 关闭查找并清空命中装饰。
    await wrapper.get(".editor-find").trigger("keydown", { key: "Escape" });
    await flushPromises();
    expect(wrapper.find(".editor-find").exists()).toBe(false);
    expect(lastFindEffect()?.value.matches).toEqual([]);
  });

  it("hides replace entry and never mutates the document in read-only previews", async () => {
    const wrapper = await mountPreview({ text: "cat category cat", fileName: "notes.txt" });
    await wrapper.get(".preview-editor").trigger("keydown", { key: "h", ctrlKey: true });
    expect(wrapper.find(".editor-find").exists()).toBe(true);
    // 默认只读：不渲染替换折叠按钮与替换行（含输入框/按钮）。
    expect(wrapper.find(".editor-find-toggle").exists()).toBe(false);
    expect(wrapper.find(".editor-find-replace").exists()).toBe(false);
    const inputs = wrapper.findAll(".editor-find-input");
    expect(inputs).toHaveLength(1);
    await inputs[0].setValue("cat");
    const wordButton = wrapper.get('button[aria-label="Whole word"]');
    await wordButton.trigger("click");
    await vi.waitFor(() => expect(wrapper.get(".editor-find-count").text()).toBe("1/2"));
    expect(wrapper.findAll(".editor-find-action")).toHaveLength(0);
    expect(cm.views[0].doc).toBe("cat category cat");
    expect(wrapper.emitted("change")).toBeUndefined();
  });

  it("supports regex/whole-word options and replace-all through the find bar when editable", async () => {
    const wrapper = await mountPreview({ text: "cat category cat", fileName: "notes.txt", editable: true });
    await wrapper.get(".preview-editor").trigger("keydown", { key: "h", ctrlKey: true });
    expect(wrapper.find(".editor-find").exists()).toBe(true);
    expect(wrapper.find(".editor-find-toggle").exists()).toBe(true);
    const inputs = wrapper.findAll(".editor-find-input");
    await inputs[0].setValue("cat");
    // 切换全字匹配（按钮 aria-pressed 为 false → 点击后 true）
    const wordButton = wrapper.get('button[aria-label="Whole word"]');
    await wordButton.trigger("click");
    await vi.waitFor(() => expect(wrapper.get(".editor-find-count").text()).toBe("1/2"));
    await inputs[1].setValue("dog");
    const actions = wrapper.findAll(".editor-find-action");
    await actions[1].trigger("click");
    await flushPromises();
    expect(cm.views[0].doc).toBe("dog category dog");
    expect(wrapper.emitted("change")?.at(-1)).toEqual(["dog category dog"]);
  });

  it("does not replace a non-match selection; falls back to the active match", async () => {
    const wrapper = await mountPreview({ text: "cat category cat", editable: true });
    await wrapper.get(".preview-editor").trigger("keydown", { key: "h", ctrlKey: true });
    const inputs = wrapper.findAll(".editor-find-input");
    await inputs[0].setValue("cat");
    await vi.waitFor(() => expect(wrapper.get(".editor-find-count").text()).toBe("1/3"));
    await inputs[1].setValue("dog");
    // 手动选中非匹配片段（"gor"），替换应回退到当前匹配（第一个 cat）而非改写选区。
    cm.views[0].dispatch({ selection: { anchor: 8, head: 11 } });
    const replaceButton = wrapper.findAll(".editor-find-action")[0];
    await replaceButton.trigger("click");
    await flushPromises();
    expect(cm.views[0].doc).toBe("dog category cat");
  });

  it("stops Escape propagation from the find bar and host so the outer document keydown is not triggered", async () => {
    const host = document.createElement("div");
    document.body.appendChild(host);
    const wrapper = await mountPreview({ text: "hello", attachTo: host });
    const docListener = vi.fn();
    document.addEventListener("keydown", docListener);
    try {
      await wrapper.get(".preview-editor").trigger("keydown", { key: "f", ctrlKey: true });
      await wrapper.get(".editor-find-input").trigger("keydown", { key: "Escape" });
      await flushPromises();
      expect(wrapper.find(".editor-find").exists()).toBe(false);
      expect(docListener).not.toHaveBeenCalled();

      // 编辑器区域按 Esc 同样由宿主处理并阻止冒泡，不触发外层 document。
      await wrapper.get(".preview-editor").trigger("keydown", { key: "f", ctrlKey: true });
      await wrapper.get(".preview-editor").trigger("keydown", { key: "Escape" });
      await flushPromises();
      expect(wrapper.find(".editor-find").exists()).toBe(false);
      expect(docListener).not.toHaveBeenCalled();
    } finally {
      document.removeEventListener("keydown", docListener);
      wrapper.unmount();
      host.remove();
    }
  });

  it("intercepts Mod+F/H/F3 even while the find input is focused", async () => {
    const host = document.createElement("div");
    document.body.appendChild(host);
    const wrapper = await mountPreview({ text: "hello world hello", attachTo: host });
    const docListener = vi.fn();
    document.addEventListener("keydown", docListener);
    try {
      await wrapper.get(".preview-editor").trigger("keydown", { key: "f", ctrlKey: true });
      const input = wrapper.get(".editor-find-input");
      await input.setValue("hello");
      await vi.waitFor(() => expect(wrapper.get(".editor-find-count").text()).toBe("1/2"));

      // 查找框聚焦时 Mod+F 不落浏览器默认行为，保持浮层打开并重新聚焦/全选输入。
      await input.trigger("keydown", { key: "f", ctrlKey: true });
      expect(wrapper.find(".editor-find").exists()).toBe(true);
      expect(document.activeElement).toBe(input.element);

      // 只读下 Mod+H 也不弹出替换入口。
      await input.trigger("keydown", { key: "h", ctrlKey: true });
      expect(wrapper.find(".editor-find-replace").exists()).toBe(false);

      // 查找框聚焦时 F3 / Shift+F3 仍由宿主分流推进匹配，而非冒泡到浏览器。
      await input.trigger("keydown", { key: "F3" });
      await vi.waitFor(() => expect(cm.views[0].state.selection.main).toMatchObject({ from: 0, to: 5 }));
      await input.trigger("keydown", { key: "F3" });
      await vi.waitFor(() => expect(cm.views[0].state.selection.main).toMatchObject({ from: 12, to: 17 }));
      await input.trigger("keydown", { key: "F3", shiftKey: true });
      await vi.waitFor(() => expect(cm.views[0].state.selection.main).toMatchObject({ from: 0, to: 5 }));
      expect(docListener).not.toHaveBeenCalled();
    } finally {
      document.removeEventListener("keydown", docListener);
      wrapper.unmount();
      host.remove();
    }
  });

  it("destroys the editor on unmount", async () => {
    const wrapper = await mountPreview();
    wrapper.unmount();
    expect(cm.views[0].destroyed).toBe(true);
  });
});
