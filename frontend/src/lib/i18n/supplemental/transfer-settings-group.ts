// 增量文案表（自 lib/i18n.ts 纯搬移）：七语键集与占位符一致性由
// workbench.spec.ts 与 i18nKeyReferences.spec.ts 双向校验；合并顺序见 i18n.ts。

// #337：传输设置分组（上传相关设置独立成「上传设置」组 + 传输 tab 导航标签
// 中性化，不再叫「下载设置」）与 SFTP 面板快捷键说明。七语齐套，缺一即被
// workbench.spec 的键集对比测试拦下。

export const transferSettingsGroupMessages: Record<string, Record<string, string>> = {
  en: {
    "settingsNav.transfer": "Transfer",
    "uploadSettings.title": "Uploads",
  },
  "zh-CN": {
    "settingsNav.transfer": "传输",
    "uploadSettings.title": "上传设置",
  },
  "zh-TW": {
    "settingsNav.transfer": "傳輸",
    "uploadSettings.title": "上傳設定",
  },
  es: {
    "settingsNav.transfer": "Transferencias",
    "uploadSettings.title": "Subidas",
  },
  it: {
    "settingsNav.transfer": "Trasferimenti",
    "uploadSettings.title": "Caricamenti",
  },
  ja: {
    "settingsNav.transfer": "転送",
    "uploadSettings.title": "アップロード",
  },
  "pt-BR": {
    "settingsNav.transfer": "Transferências",
    "uploadSettings.title": "Envios",
  },
};
