// 自定义构建增量文案（自 lib/i18n.ts 平铺，七语键集一致）：
// 双击「用外部编辑器打开」、概览页内存卡标题、外部编辑器打开的保存/冲突提示。
// 合并顺序见 index.ts；键与占位符一致性由既有 i18n 用例校验。

export const customMetricsMessages: Record<string, Record<string, string>> = {
  en: { "metricsMemoryTopTitle": "Memory usage detail" },
  es: { "metricsMemoryTopTitle": "Detalle de uso de memoria" },
  it: { "metricsMemoryTopTitle": "Dettaglio utilizzo memoria" },
  ja: { "metricsMemoryTopTitle": "メモリ使用量の詳細" },
  "pt-BR": { "metricsMemoryTopTitle": "Detalhe do uso de memória" },
  "zh-CN": { "metricsMemoryTopTitle": "内存使用详细" },
  "zh-TW": { "metricsMemoryTopTitle": "記憶體使用詳細" },
};

export const customFileBrowseMessages: Record<string, Record<string, string>> = {
  "en": {
    "fileBrowse.doubleClick.external": "Open in external editor",
    "fileBrowse.doubleClickHint": "How double-clicking an SFTP file opens it: “Edit” jumps straight into text editing (files that cannot be edited still fall back to preview); “Open in external editor” hands the file to the resolved local editor (extension association → default editor → system default) and uploads changes back on save; “Preview” opens a read-only preview and you can edit from there.",
  },
  "es": {
    "fileBrowse.doubleClick.external": "Abrir en editor externo",
    "fileBrowse.doubleClickHint": "Cómo se abre un archivo SFTP con doble clic: «Editar» entra directamente en la edición de texto (los archivos no editables vuelven a la vista previa); «Abrir en editor externo» entrega el archivo al editor local resuelto (asociación de extensión → editor predeterminado → programa del sistema) y sube los cambios al guardar; «Vista previa» abre una vista de solo lectura desde la que se puede editar después.",
  },
  "it": {
    "fileBrowse.doubleClick.external": "Apri nell'editor esterno",
    "fileBrowse.doubleClickHint": "Come si apre un file SFTP con doppio clic: \"Modifica\" passa direttamente alla modifica del testo (i file non modificabili restano in anteprima); \"Apri nell'editor esterno\" affida il file all'editor locale risolto (associazione estensione → editor predefinito → programma di sistema) e ricarica le modifiche al salvataggio; \"Anteprima\" apre una vista in sola lettura da cui è possibile modificare in seguito.",
  },
  "ja": {
    "fileBrowse.doubleClick.external": "外部エディタで開く",
    "fileBrowse.doubleClickHint": "SFTP ファイルをダブルクリックしたときの開き方：「編集」はテキスト編集に直接入ります（編集できないファイルはプレビューに戻ります）；「外部エディタで開く」は解決済みのローカルエディタ（拡張子の関連付け → 既定のエディタ → システム既定）に渡し、保存時に変更を自動で書き戻します；「プレビュー」は読み取り専用で開き、後から手動で編集できます。",
  },
  "pt-BR": {
    "fileBrowse.doubleClick.external": "Abrir no editor externo",
    "fileBrowse.doubleClickHint": "Como os arquivos SFTP são abertos com duplo clique: \"Editar\" entra diretamente na edição de texto (arquivos não editáveis voltam à visualização); \"Abrir no editor externo\" entrega o arquivo ao editor local resolvido (associação de extensão → editor padrão → programa do sistema) e envia as alterações ao salvar; \"Visualizar\" abre somente leitura e permite editar manualmente depois.",
  },
  "zh-CN": {
    "fileBrowse.doubleClick.external": "用外部编辑器打开",
    "fileBrowse.doubleClickHint": "双击 SFTP 文件时的打开方式：「编辑」直接进入文本编辑（不可编辑的文件自动回落预览）；「用外部编辑器打开」按「扩展名关联 → 默认编辑器 → 系统默认程序」解析后交给本机编辑器，保存后自动回传服务器；「预览」打开只读预览，需要时再手动编辑。",
  },
  "zh-TW": {
    "fileBrowse.doubleClick.external": "用外部編輯器開啟",
    "fileBrowse.doubleClickHint": "雙擊 SFTP 檔案時的開啟方式：「編輯」直接進入文字編輯（不可編輯的檔案自動回落預覽）；「用外部編輯器開啟」依「副檔名關聯 → 預設編輯器 → 系統預設程式」解析後交給本機編輯器，儲存後自動回傳伺服器；「預覽」開啟唯讀預覽，需要時再手動編輯。",
  },
};


export const customExternalEditMessages: Record<string, Record<string, string>> = {
  en: {
    "sftpEdit.opening": "Downloading a copy and opening “{name}” in the external editor…",
    "sftpEdit.conflictTitle": "Remote file changed",
    "sftpEdit.conflictMessage": "“{name}” changed on the server after it was opened. Overwrite the server file with your local copy?",
    "sftpEdit.conflictGoneMessage": "“{name}” is no longer on the server (or cannot be read). Upload the local copy anyway?",
    "sftpEdit.conflictDetail": "When opened: {base} · Server now: {current}",
    "sftpEdit.conflictMissing": "not found",
    "sftpEdit.conflictOverwrite": "Overwrite server file",
    "sftpEdit.conflictCancelled": "Upload cancelled — the server file was left unchanged.",
  },
  es: {
    "sftpEdit.opening": "Descargando una copia y abriendo «{name}» en el editor externo…",
    "sftpEdit.conflictTitle": "El archivo remoto ha cambiado",
    "sftpEdit.conflictMessage": "«{name}» cambió en el servidor después de abrirlo. ¿Sobrescribir el archivo del servidor con tu copia local?",
    "sftpEdit.conflictGoneMessage": "«{name}» ya no existe en el servidor (o no se puede leer). ¿Subir igualmente la copia local?",
    "sftpEdit.conflictDetail": "Al abrir: {base} · Servidor ahora: {current}",
    "sftpEdit.conflictMissing": "no encontrado",
    "sftpEdit.conflictOverwrite": "Sobrescribir archivo del servidor",
    "sftpEdit.conflictCancelled": "Subida cancelada — el archivo del servidor no se modificó.",
  },
  it: {
    "sftpEdit.opening": "Download di una copia e apertura di «{name}» nell'editor esterno…",
    "sftpEdit.conflictTitle": "Il file remoto è cambiato",
    "sftpEdit.conflictMessage": "«{name}» è cambiato sul server dopo l'apertura. Sovrascrivere il file sul server con la copia locale?",
    "sftpEdit.conflictGoneMessage": "«{name}» non esiste più sul server (o non è leggibile). Caricare comunque la copia locale?",
    "sftpEdit.conflictDetail": "All'apertura: {base} · Server ora: {current}",
    "sftpEdit.conflictMissing": "non trovato",
    "sftpEdit.conflictOverwrite": "Sovrascrivi file sul server",
    "sftpEdit.conflictCancelled": "Caricamento annullato — il file sul server non è stato modificato.",
  },
  ja: {
    "sftpEdit.opening": "コピーをダウンロードして外部エディタで「{name}」を開いています…",
    "sftpEdit.conflictTitle": "リモートのファイルが変更されました",
    "sftpEdit.conflictMessage": "「{name}」は開いた後にサーバー上で変更されています。ローカルのコピーでサーバーのファイルを上書きしますか？",
    "sftpEdit.conflictGoneMessage": "「{name}」はサーバー上に存在しない（または読み取れない）状態です。ローカルのコピーをアップロードしますか？",
    "sftpEdit.conflictDetail": "開いた時: {base} · 現在のサーバー: {current}",
    "sftpEdit.conflictMissing": "見つかりません",
    "sftpEdit.conflictOverwrite": "サーバーのファイルを上書き",
    "sftpEdit.conflictCancelled": "アップロードをキャンセルしました — サーバーのファイルは変更されていません。",
  },
  "pt-BR": {
    "sftpEdit.opening": "Baixando uma cópia e abrindo «{name}» no editor externo…",
    "sftpEdit.conflictTitle": "O arquivo remoto foi alterado",
    "sftpEdit.conflictMessage": "«{name}» foi alterado no servidor depois de ser aberto. Sobrescrever o arquivo do servidor com a sua cópia local?",
    "sftpEdit.conflictGoneMessage": "«{name}» não existe mais no servidor (ou não pode ser lido). Enviar a cópia local mesmo assim?",
    "sftpEdit.conflictDetail": "Ao abrir: {base} · Servidor agora: {current}",
    "sftpEdit.conflictMissing": "não encontrado",
    "sftpEdit.conflictOverwrite": "Sobrescrever arquivo do servidor",
    "sftpEdit.conflictCancelled": "Envio cancelado — o arquivo do servidor não foi alterado.",
  },
  "zh-CN": {
    "sftpEdit.opening": "正在下载副本并用外部编辑器打开「{name}」…",
    "sftpEdit.conflictTitle": "远端文件已变更",
    "sftpEdit.conflictMessage": "「{name}」打开后已被服务器上的其他修改更新。仍要用本地副本覆盖服务器文件吗？",
    "sftpEdit.conflictGoneMessage": "「{name}」在服务器上已不存在（或无法读取）。仍要上传本地副本吗？",
    "sftpEdit.conflictDetail": "打开时：{base} · 当前服务器：{current}",
    "sftpEdit.conflictMissing": "未找到",
    "sftpEdit.conflictOverwrite": "覆盖服务器文件",
    "sftpEdit.conflictCancelled": "已取消上传——服务器文件未改动。",
  },
  "zh-TW": {
    "sftpEdit.opening": "正在下載副本並用外部編輯器開啟「{name}」…",
    "sftpEdit.conflictTitle": "遠端檔案已變更",
    "sftpEdit.conflictMessage": "「{name}」開啟後已被伺服器上的其他修改更新。仍要用本機副本覆寫伺服器檔案嗎？",
    "sftpEdit.conflictGoneMessage": "「{name}」在伺服器上已不存在（或無法讀取）。仍要上傳本機副本嗎？",
    "sftpEdit.conflictDetail": "開啟時：{base} · 目前伺服器：{current}",
    "sftpEdit.conflictMissing": "未找到",
    "sftpEdit.conflictOverwrite": "覆寫伺服器檔案",
    "sftpEdit.conflictCancelled": "已取消上傳——伺服器檔案未變動。",
  },
};
