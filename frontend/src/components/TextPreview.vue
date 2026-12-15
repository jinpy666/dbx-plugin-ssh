<script setup lang="ts">
// 部分逻辑参考 apolloqi123/dbx-plugin-remotex（MIT）
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { basicSetup } from "codemirror";
import { EditorState, type Extension } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { HighlightStyle, syntaxHighlighting } from "@codemirror/language";
import { tags } from "@lezer/highlight";
// 语法高亮调色板来自 shared 公共层（唯一实现点），暗色为提亮后的 GitHub Dark 系。
import { dbxSyntaxHighlight } from "../../../shared/frontend/editorTheme";
// 主题样式对象抽到 lib/（纯数据）：activeLine 的透明度契约由单测锁定（#214，
// 选区层 z-index -1 在内容之下，实色 activeLine 会盖住选区）；查找命中样式同处。
import { textPreviewTheme } from "../lib/textPreviewTheme";
import { workbenchMessage } from "../lib/i18n";
import { loadLanguageSupport } from "../lib/editor/languageSupport";
import {
  activeFindIndex,
  collectFindMatches,
  cycleFindIndex,
  replacementChanges,
  replacementForMatch,
  selectionMatches,
  type FindMatchRange,
  type FindOptions,
} from "../lib/editor/editorFind";
import {
  searchHighlightsExtension,
  setSearchHighlights,
} from "../lib/editor/searchHighlights";
import EditorFindBar from "./EditorFindBar.vue";

const props = defineProps<{
  text: string;
  fileName: string;
  appearance: DbxPluginAppearance;
  editable?: boolean;
  /** 可选本地化函数；未传入时回退英文（App/PreviewPane/JsonPreviewPanel 均传入）。 */
  t?: (key: string, values?: Record<string, string | number>) => string;
}>();

const emit = defineEmits<{
  change: [text: string];
}>();

const FALLBACK_LOCALE = "en";
const tr = (key: string, values?: Record<string, string | number>): string =>
  props.t ? props.t(key, values) : workbenchMessage(FALLBACK_LOCALE, key, values);

const host = ref<HTMLElement>();
const findBar = ref<InstanceType<typeof EditorFindBar>>();
let view: EditorView | undefined;
let generation = 0;

// —— 查找/替换（VS Code 风格浮层，Ctrl/Cmd+F / Ctrl/Cmd+H）———————
// basicSetup 自带的底部搜索面板保持禁用：Mod-F/Mod-H 在编辑器容器上以捕获
// 阶段拦截，改为驱动这个右上角浮层；匹配由文档文本 + RegExp 计算，避免依赖
// @codemirror/search 的 UI 和额外依赖（纯算法见 lib/editor/editorFind.ts）。
// 命中高亮经 lib/editor/searchHighlights.ts 的 Decoration.mark 装饰送入编辑器：
// 焦点在查找框时选区不可见，装饰不受焦点影响。
const findOpen = ref(false);
const replaceOpen = ref(false);
const query = ref("");
const replacement = ref("");
const caseSensitive = ref(false);
const wholeWord = ref(false);
const useRegex = ref(false);
const invalidRegex = ref(false);
const matches = ref<FindMatchRange[]>([]);
const activeMatch = ref(0);
let findTimer: ReturnType<typeof setTimeout> | undefined;

const countLabel = computed(() => {
  if (!findOpen.value || !query.value) return "";
  if (invalidRegex.value || !matches.value.length) return tr("terminalSearch.noMatch");
  return tr("terminalSearch.matchIndex", { index: activeMatch.value + 1, count: matches.value.length });
});

function findOptions(): FindOptions {
  return { caseSensitive: caseSensitive.value, wholeWord: wholeWord.value, useRegex: useRegex.value };
}

function docText(): string {
  return view?.state.doc.toString() ?? "";
}

function selectionMain(): { from: number; to: number; head: number } | undefined {
  return view?.state.selection?.main;
}

/** 把当前匹配集同步为编辑器装饰（所有命中 + 当前命中两种颜色）。 */
function applyFindDecorations(): void {
  if (!view) return;
  view.dispatch({
    effects: setSearchHighlights.of({
      matches: findOpen.value ? matches.value : [],
      active: activeMatch.value,
    }),
  });
}

function refreshMatches(): void {
  if (!findOpen.value) {
    matches.value = [];
    applyFindDecorations();
    return;
  }
  const { matches: found, invalidRegex: invalid } = collectFindMatches(docText(), query.value, findOptions());
  invalidRegex.value = invalid;
  matches.value = found;
  if (!found.length) {
    activeMatch.value = 0;
    applyFindDecorations();
    return;
  }
  activeMatch.value = activeFindIndex(found, selectionMain());
  applyFindDecorations();
}

function scheduleFind(immediate = false): void {
  if (findTimer) clearTimeout(findTimer);
  findTimer = setTimeout(() => {
    findTimer = undefined;
    refreshMatches();
  }, immediate ? 0 : 90);
}

function selectMatch(index: number): void {
  const list = matches.value;
  if (!view || !list.length) return;
  const next = cycleFindIndex(index, list.length, 0);
  activeMatch.value = next;
  const { from, to } = list[next];
  view.dispatch({
    selection: { anchor: from, head: to },
    scrollIntoView: true,
    effects: setSearchHighlights.of({ matches: list, active: next }),
  });
}

function findNext(): void {
  if (!matches.value.length) return;
  const advance = selectionMatches(selectionMain(), matches.value[activeMatch.value]);
  selectMatch(advance ? cycleFindIndex(activeMatch.value, matches.value.length, 1) : activeMatch.value);
}

function findPrev(): void {
  if (!matches.value.length) return;
  const advance = selectionMatches(selectionMain(), matches.value[activeMatch.value]);
  selectMatch(advance ? cycleFindIndex(activeMatch.value, matches.value.length, -1) : activeMatch.value);
}

function replaceCurrent(): void {
  if (!view || props.editable !== true) return;
  const selection = selectionMain();
  // 仅当选区恰好是当前匹配项时替换选区；任意非匹配选区回退到当前匹配项。
  const selectedMatch =
    selection && selection.from !== selection.to
      ? matches.value.find((match) => match.from === selection.from && match.to === selection.to)
      : undefined;
  const target = selectedMatch ?? matches.value[activeMatch.value];
  if (!target) return;
  const matched = docText().slice(target.from, target.to);
  view.dispatch({
    changes: {
      from: target.from,
      to: target.to,
      insert: replacementForMatch(matched, replacement.value, query.value, findOptions()),
    },
  });
  refreshMatches();
  findNext();
}

function replaceAll(): void {
  if (!view || props.editable !== true || !matches.value.length) return;
  const changes = replacementChanges(docText(), matches.value, replacement.value, query.value, findOptions());
  view.dispatch({ changes });
  refreshMatches();
}

function openFind(withReplace: boolean): void {
  if (!view) return;
  const selection = selectionMain();
  if (selection && selection.from !== selection.to) {
    const selected = docText().slice(selection.from, selection.to);
    if (selected && !selected.includes("\n")) query.value = selected;
  }
  findOpen.value = true;
  replaceOpen.value = (withReplace || replaceOpen.value) && props.editable === true;
  refreshMatches();
  void nextTick(() => findBar.value?.focusFind());
}

function closeFind(): void {
  if (findTimer) {
    clearTimeout(findTimer);
    findTimer = undefined;
  }
  findOpen.value = false;
  matches.value = [];
  invalidRegex.value = false;
  applyFindDecorations();
  void nextTick(() => view?.focus?.());
}

function toggleReplace(): void {
  if (props.editable !== true) return;
  replaceOpen.value = !replaceOpen.value;
  if (replaceOpen.value) {
    void nextTick(() => findBar.value?.focusReplace());
  }
}

/** Captures Mod-F/Mod-H/F3/Escape before CodeMirror's own search keymap. */
function onHostKeydown(event: KeyboardEvent): void {
  const target = event.target as HTMLElement | null;
  const inFindBar = Boolean(target?.closest(".editor-find"));
  const mod = event.metaKey || event.ctrlKey;
  const key = event.key.toLowerCase();
  // 查找框聚焦时也要拦截导航快捷键，避免落到浏览器/宿主行为。
  if (mod && !event.altKey && key === "f") {
    event.preventDefault();
    event.stopPropagation();
    if (findOpen.value) void nextTick(() => findBar.value?.focusFind());
    else openFind(false);
    return;
  }
  if (mod && !event.altKey && key === "h") {
    event.preventDefault();
    event.stopPropagation();
    if (props.editable !== true) {
      if (!findOpen.value) openFind(false);
      return;
    }
    if (findOpen.value) {
      replaceOpen.value = true;
      void nextTick(() => findBar.value?.focusReplace());
    } else {
      openFind(true);
    }
    return;
  }
  if (findOpen.value && event.key === "F3") {
    event.preventDefault();
    event.stopPropagation();
    if (event.shiftKey) findPrev();
    else findNext();
    return;
  }
  if (inFindBar) return;
  if (findOpen.value && event.key === "Escape") {
    event.preventDefault();
    event.stopPropagation();
    closeFind();
  }
}

watch([query, caseSensitive, wholeWord, useRegex], () => scheduleFind());
watch(findOpen, (open) => {
  if (open) scheduleFind(true);
});

function previewTheme() {
  return EditorView.theme(
    textPreviewTheme(props.appearance.colors, props.appearance.colorScheme, props.appearance.terminal),
    { dark: props.appearance.colorScheme === "dark" },
  );
}

async function extensions() {
  const support = await loadLanguageSupport(props.fileName);
  return [
    basicSetup,
    searchHighlightsExtension,
    // basicSetup 内置 defaultHighlightStyle 是浅底配色，暗色下发暗；此处按宿主
    // 明暗注入 shared 调色板高亮（后声明者优先，内置样式退为 fallback），
    // appearance 变化重建编辑器时随 colorScheme 自然跟随。
    dbxSyntaxHighlight(props.appearance.colorScheme, { HighlightStyle, syntaxHighlighting, tags }) as Extension,
    EditorState.readOnly.of(!props.editable),
    EditorView.editable.of(props.editable === true),
    EditorView.lineWrapping,
    previewTheme(),
    EditorView.updateListener.of((update) => {
      if (update.docChanged) {
        emit("change", update.state.doc.toString());
        if (findOpen.value) scheduleFind();
      }
    }),
    ...(support ? [support] : []),
  ];
}

async function createEditor() {
  const current = ++generation;
  if (props.editable !== true) replaceOpen.value = false;
  const configured = await extensions();
  if (!host.value || current !== generation) return;
  // Seed the new editor with the live document so edits survive theme or
  // editable-mode re-creations; fall back to the incoming text on first mount.
  const doc = view?.state.doc.toString() ?? props.text;
  view?.destroy();
  view = new EditorView({
    parent: host.value,
    state: EditorState.create({ doc, extensions: configured }),
  });
  // 主题/只读切换会重建编辑器：旧的装饰随旧 state 销毁，按新文档重算一次。
  if (findOpen.value) refreshMatches();
}

onMounted(createEditor);
watch(() => [props.fileName, props.appearance, props.editable] as const, createEditor, { deep: true });
watch(() => props.text, (text) => {
  if (!view || text === view.state.doc.toString()) return;
  view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: text } });
});
onBeforeUnmount(() => {
  generation += 1;
  if (findTimer) clearTimeout(findTimer);
  view?.destroy();
});
</script>

<template>
  <div ref="host" class="preview-editor" @keydown.capture="onHostKeydown">
    <EditorFindBar
      v-if="findOpen"
      ref="findBar"
      :t="tr"
      :query="query"
      :replacement="replacement"
      :count-label="countLabel"
      :invalid-regex="invalidRegex"
      :editable="props.editable === true"
      :replace-open="replaceOpen"
      :case-sensitive="caseSensitive"
      :whole-word="wholeWord"
      :use-regex="useRegex"
      @update:query="query = $event"
      @update:replacement="replacement = $event"
      @update:case-sensitive="caseSensitive = $event"
      @update:whole-word="wholeWord = $event"
      @update:use-regex="useRegex = $event"
      @next="findNext"
      @prev="findPrev"
      @close="closeFind"
      @toggle-replace="toggleReplace"
      @replace="replaceCurrent"
      @replace-all="replaceAll"
    />
  </div>
</template>

<style scoped>
.preview-editor {
  position: relative;
}
</style>
