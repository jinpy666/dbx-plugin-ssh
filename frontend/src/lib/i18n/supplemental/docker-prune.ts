// 增量文案表：Docker 清理（prune）预览与执行。
// 键走 supplemental 平铺 dotted key 合并，七语键集由 workbench.spec.ts 校验。

export const dockerPruneMessages: Record<string, Record<string, string>> = {
  en: {
    "docker.pruneTitle": "Reclaim space",
    "docker.pruneHint":
      "Preview what a cleanup removes, then confirm. Only unused objects are listed.",
    "docker.pruneTargetContainers": "Stopped containers",
    "docker.pruneTargetImages": "Dangling images",
    "docker.pruneTargetVolumes": "Unused volumes",
    "docker.pruneTargetNetworks": "Unused networks",
    "docker.pruneTargetBuildCache": "Build cache",
    "docker.prunePreviewTitle": "Clean up {target}",
    "docker.pruneWarning":
      "This permanently deletes the listed objects. Volumes are removed even when they still hold data you may need.",
    "docker.pruneReclaimable": "Reclaimable",
    "docker.pruneCount": "{count} item(s)",
    "docker.pruneEmpty": "Nothing to clean up in this category.",
    "docker.pruneConfirm": "Clean up",
    "docker.pruneDone": "Done",
    "docker.pruneApplied": "Reclaimed {size}.",
    "docker.pruneUnavailable":
      "The container engine is not reachable, so nothing can be cleaned up.",
    "docker.pruneNeedsSudo":
      "The engine rejected the request. Enable sudo in the engine settings and retry.",
  },
  es: {
    "docker.pruneTitle": "Liberar espacio",
    "docker.pruneHint":
      "Previsualiza qué elimina cada limpieza y confirma. Solo se listan objetos sin uso.",
    "docker.pruneTargetContainers": "Contenedores detenidos",
    "docker.pruneTargetImages": "Imágenes huérfanas",
    "docker.pruneTargetVolumes": "Volúmenes sin uso",
    "docker.pruneTargetNetworks": "Redes sin uso",
    "docker.pruneTargetBuildCache": "Caché de compilación",
    "docker.prunePreviewTitle": "Limpiar {target}",
    "docker.pruneWarning":
      "Esto elimina de forma permanente los objetos listados. Los volúmenes se eliminan aunque aún contengan datos que puedas necesitar.",
    "docker.pruneReclaimable": "Recuperable",
    "docker.pruneCount": "{count} elemento(s)",
    "docker.pruneEmpty": "No hay nada que limpiar en esta categoría.",
    "docker.pruneConfirm": "Limpiar",
    "docker.pruneDone": "Listo",
    "docker.pruneApplied": "Recuperado {size}.",
    "docker.pruneUnavailable":
      "El motor de contenedores no responde, no se puede limpiar.",
    "docker.pruneNeedsSudo":
      "El motor rechazó la petición. Activa sudo en los ajustes del motor y reintenta.",
  },
  it: {
    "docker.pruneTitle": "Libera spazio",
    "docker.pruneHint":
      "Anteprima di cosa rimuove ogni pulizia, poi conferma. Sono elencati solo gli oggetti inutilizzati.",
    "docker.pruneTargetContainers": "Container fermati",
    "docker.pruneTargetImages": "Immagini orfane",
    "docker.pruneTargetVolumes": "Volumi inutilizzati",
    "docker.pruneTargetNetworks": "Reti inutilizzate",
    "docker.pruneTargetBuildCache": "Cache di build",
    "docker.prunePreviewTitle": "Pulisci {target}",
    "docker.pruneWarning":
      "L'operazione elimina definitivamente gli oggetti elencati. I volumi vengono rimossi anche se contengono ancora dati che potresti servirti.",
    "docker.pruneReclaimable": "Recuperabile",
    "docker.pruneCount": "{count} elemento/i",
    "docker.pruneEmpty": "Non c'è nulla da pulire in questa categoria.",
    "docker.pruneConfirm": "Pulisci",
    "docker.pruneDone": "Fatto",
    "docker.pruneApplied": "Recuperati {size}.",
    "docker.pruneUnavailable":
      "Il motore dei container non è raggiungibile, impossibile pulire.",
    "docker.pruneNeedsSudo":
      "Il motore ha rifiutato la richiesta. Attiva sudo nelle impostazioni del motore e riprova.",
  },
  ja: {
    "docker.pruneTitle": "容量を解放",
    "docker.pruneHint":
      "クリーンアップで削除される内容を確認してから実行します。未使用のオブジェクトのみ表示されます。",
    "docker.pruneTargetContainers": "停止中のコンテナ",
    "docker.pruneTargetImages": "未使用イメージ（ダングリング）",
    "docker.pruneTargetVolumes": "未使用のボリューム",
    "docker.pruneTargetNetworks": "未使用のネットワーク",
    "docker.pruneTargetBuildCache": "ビルドキャッシュ",
    "docker.prunePreviewTitle": "{target}をクリーンアップ",
    "docker.pruneWarning":
      "一覧のオブジェクトは完全に削除されます。ボリュームは必要なデータが残っていても削除されます。",
    "docker.pruneReclaimable": "解放可能",
    "docker.pruneCount": "{count} 件",
    "docker.pruneEmpty": "このカテゴリに削除対象はありません。",
    "docker.pruneConfirm": "クリーンアップ",
    "docker.pruneDone": "完了",
    "docker.pruneApplied": "{size} を解放しました。",
    "docker.pruneUnavailable":
      "コンテナエンジンに接続できないため、クリーンアップできません。",
    "docker.pruneNeedsSudo":
      "エンジンが要求を拒否しました。エンジン設定で sudo を有効にして再試行してください。",
  },
  "pt-BR": {
    "docker.pruneTitle": "Liberar espaço",
    "docker.pruneHint":
      "Pré-visualize o que cada limpeza remove e confirme. Apenas objetos sem uso são listados.",
    "docker.pruneTargetContainers": "Contêineres parados",
    "docker.pruneTargetImages": "Imagens órfãs",
    "docker.pruneTargetVolumes": "Volumes sem uso",
    "docker.pruneTargetNetworks": "Redes sem uso",
    "docker.pruneTargetBuildCache": "Cache de build",
    "docker.prunePreviewTitle": "Limpar {target}",
    "docker.pruneWarning":
      "Isto exclui permanentemente os objetos listados. Volumes são removidos mesmo que ainda contenham dados que você precise.",
    "docker.pruneReclaimable": "Recuperável",
    "docker.pruneCount": "{count} item(ns)",
    "docker.pruneEmpty": "Nada para limpar nesta categoria.",
    "docker.pruneConfirm": "Limpar",
    "docker.pruneDone": "Concluído",
    "docker.pruneApplied": "Recuperado {size}.",
    "docker.pruneUnavailable":
      "O motor de contêineres não está acessível, não é possível limpar.",
    "docker.pruneNeedsSudo":
      "O motor recusou a solicitação. Ative o sudo nas configurações do motor e tente novamente.",
  },
  "zh-CN": {
    "docker.pruneTitle": "回收空间",
    "docker.pruneHint": "先预览各清理项会删掉什么，再确认执行；只列出未使用的对象。",
    "docker.pruneTargetContainers": "已停止容器",
    "docker.pruneTargetImages": "悬空镜像",
    "docker.pruneTargetVolumes": "未使用卷",
    "docker.pruneTargetNetworks": "未使用网络",
    "docker.pruneTargetBuildCache": "构建缓存",
    "docker.prunePreviewTitle": "清理{target}",
    "docker.pruneWarning":
      "列表中的对象会被永久删除。卷即使仍含有你需要的数据也会被移除。",
    "docker.pruneReclaimable": "可回收",
    "docker.pruneCount": "{count} 项",
    "docker.pruneEmpty": "该分类没有可清理的对象。",
    "docker.pruneConfirm": "清理",
    "docker.pruneDone": "完成",
    "docker.pruneApplied": "已回收 {size}。",
    "docker.pruneUnavailable": "容器引擎不可达，无法清理。",
    "docker.pruneNeedsSudo": "引擎拒绝了请求。请在引擎设置中启用 sudo 后重试。",
  },
  "zh-TW": {
    "docker.pruneTitle": "回收空間",
    "docker.pruneHint": "先預覽各清理項目會刪除什麼，再確認執行；只列出未使用的物件。",
    "docker.pruneTargetContainers": "已停止容器",
    "docker.pruneTargetImages": "懸空映像",
    "docker.pruneTargetVolumes": "未使用磁碟區",
    "docker.pruneTargetNetworks": "未使用網路",
    "docker.pruneTargetBuildCache": "建置快取",
    "docker.prunePreviewTitle": "清理{target}",
    "docker.pruneWarning":
      "列表中的物件會被永久刪除。磁碟區即使仍含有你需要的資料也會被移除。",
    "docker.pruneReclaimable": "可回收",
    "docker.pruneCount": "{count} 項",
    "docker.pruneEmpty": "此分類沒有可清理的物件。",
    "docker.pruneConfirm": "清理",
    "docker.pruneDone": "完成",
    "docker.pruneApplied": "已回收 {size}。",
    "docker.pruneUnavailable": "容器引擎無法連線，無法清理。",
    "docker.pruneNeedsSudo": "引擎拒絕了請求。請在引擎設定中啟用 sudo 後重試。",
  },
};
