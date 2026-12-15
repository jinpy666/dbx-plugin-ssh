// 部分逻辑参考 apolloqi123/dbx-plugin-remotex（MIT）
// 编辑器查找（VS Code 风格浮层）新增文案：只增不改，放增量表避免 i18n.ts 膨胀。
// 七语键集与占位符一致性由 workbench.spec.ts 与 i18nKeyReferences.spec.ts 校验。
export const editorFindMessages: Record<string, Record<string, string>> = {
  en: {
    "terminalSearch.fileTitle": "Search in file",
    "terminalSearch.replacePlaceholder": "Replace…",
    "terminalSearch.replace": "Replace",
    "terminalSearch.replaceAll": "Replace all",
    "terminalSearch.toggleReplace": "Toggle replace",
  },
  es: {
    "terminalSearch.fileTitle": "Buscar en el archivo",
    "terminalSearch.replacePlaceholder": "Reemplazar…",
    "terminalSearch.replace": "Reemplazar",
    "terminalSearch.replaceAll": "Reemplazar todo",
    "terminalSearch.toggleReplace": "Alternar reemplazo",
  },
  it: {
    "terminalSearch.fileTitle": "Cerca nel file",
    "terminalSearch.replacePlaceholder": "Sostituisci…",
    "terminalSearch.replace": "Sostituisci",
    "terminalSearch.replaceAll": "Sostituisci tutto",
    "terminalSearch.toggleReplace": "Attiva sostituzione",
  },
  ja: {
    "terminalSearch.fileTitle": "ファイル内を検索",
    "terminalSearch.replacePlaceholder": "置換…",
    "terminalSearch.replace": "置換",
    "terminalSearch.replaceAll": "すべて置換",
    "terminalSearch.toggleReplace": "置換を切り替え",
  },
  "pt-BR": {
    "terminalSearch.fileTitle": "Pesquisar no arquivo",
    "terminalSearch.replacePlaceholder": "Substituir…",
    "terminalSearch.replace": "Substituir",
    "terminalSearch.replaceAll": "Substituir tudo",
    "terminalSearch.toggleReplace": "Alternar substituição",
  },
  "zh-CN": {
    "terminalSearch.fileTitle": "在文件中查找",
    "terminalSearch.replacePlaceholder": "替换…",
    "terminalSearch.replace": "替换",
    "terminalSearch.replaceAll": "全部替换",
    "terminalSearch.toggleReplace": "切换替换",
  },
  "zh-TW": {
    "terminalSearch.fileTitle": "在檔案中尋找",
    "terminalSearch.replacePlaceholder": "取代…",
    "terminalSearch.replace": "取代",
    "terminalSearch.replaceAll": "全部取代",
    "terminalSearch.toggleReplace": "切換取代",
  },
};
