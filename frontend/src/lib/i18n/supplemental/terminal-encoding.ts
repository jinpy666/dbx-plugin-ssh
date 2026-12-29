// 终端字符编码（issue #374）：右键菜单「终端编码」子菜单与选项标签。
// 七语齐套，缺一即被 workbenchMessageTable 键集对比测试拦下。选项名
// 语言中立（编码名本体），附适用面说明。

export const terminalEncodingMessages: Record<string, Record<string, string>> = {
  en: {
    "terminalEncoding.menu": "Terminal encoding",
    "terminalEncoding.utf-8": "UTF-8",
    "terminalEncoding.gbk": "GBK (Simplified Chinese)",
    "terminalEncoding.gb18030": "GB18030 (GBK superset)",
  },
  "zh-CN": {
    "terminalEncoding.menu": "终端编码",
    "terminalEncoding.utf-8": "UTF-8",
    "terminalEncoding.gbk": "GBK（简体中文）",
    "terminalEncoding.gb18030": "GB18030（GBK 超集）",
  },
  "zh-TW": {
    "terminalEncoding.menu": "終端編碼",
    "terminalEncoding.utf-8": "UTF-8",
    "terminalEncoding.gbk": "GBK（簡體中文）",
    "terminalEncoding.gb18030": "GB18030（GBK 超集）",
  },
  es: {
    "terminalEncoding.menu": "Codificación del terminal",
    "terminalEncoding.utf-8": "UTF-8",
    "terminalEncoding.gbk": "GBK (chino simplificado)",
    "terminalEncoding.gb18030": "GB18030 (superconjunto de GBK)",
  },
  it: {
    "terminalEncoding.menu": "Codifica del terminale",
    "terminalEncoding.utf-8": "UTF-8",
    "terminalEncoding.gbk": "GBK (cinese semplificato)",
    "terminalEncoding.gb18030": "GB18030 (sovrainsieme di GBK)",
  },
  ja: {
    "terminalEncoding.menu": "ターミナル エンコーディング",
    "terminalEncoding.utf-8": "UTF-8",
    "terminalEncoding.gbk": "GBK（簡体字中国語）",
    "terminalEncoding.gb18030": "GB18030（GBK のスーパーセット）",
  },
  "pt-BR": {
    "terminalEncoding.menu": "Codificação do terminal",
    "terminalEncoding.utf-8": "UTF-8",
    "terminalEncoding.gbk": "GBK (chinês simplificado)",
    "terminalEncoding.gb18030": "GB18030 (superconjunto do GBK)",
  },
};
