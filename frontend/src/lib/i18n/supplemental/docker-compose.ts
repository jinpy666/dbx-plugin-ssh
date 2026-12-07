// 增量文案表：Docker Compose 项目清单（docker/compose/list，只读）。
// 键走 supplemental 平铺 dotted key 合并，七语键集由 workbench.spec.ts 校验。

export const dockerComposeMessages: Record<string, Record<string, string>> = {
  en: {
    "docker.viewCompose": "Compose",
    "docker.composeTitle": "Compose projects",
    "docker.composeHint":
      "Projects reported by `docker compose ls`. Orchestration actions (up/down/restart) are not available here yet.",
    "docker.composeName": "Project",
    "docker.composeStatus": "Status",
    "docker.composeConfigFiles": "Config files",
    "docker.composeEmpty": "No Compose projects on this host.",
    "docker.composeUnavailable": "The Compose plugin is not installed on this host.",
    "docker.composeNeedsSudo":
      "The engine rejected the request. Enable sudo in the engine settings and retry.",
    "docker.composeLoadFailed": "Could not load Compose projects: {error}",
    "docker.composeVersion": "Compose {version}",
  },
  es: {
    "docker.viewCompose": "Compose",
    "docker.composeTitle": "Proyectos de Compose",
    "docker.composeHint":
      "Proyectos informados por `docker compose ls`. Las acciones de orquestación (up/down/restart) aún no están disponibles aquí.",
    "docker.composeName": "Proyecto",
    "docker.composeStatus": "Estado",
    "docker.composeConfigFiles": "Archivos de configuración",
    "docker.composeEmpty": "No hay proyectos de Compose en este host.",
    "docker.composeUnavailable": "El complemento Compose no está instalado en este host.",
    "docker.composeNeedsSudo":
      "El motor rechazó la petición. Activa sudo en los ajustes del motor y reintenta.",
    "docker.composeLoadFailed": "No se pudieron cargar los proyectos de Compose: {error}",
    "docker.composeVersion": "Compose {version}",
  },
  it: {
    "docker.viewCompose": "Compose",
    "docker.composeTitle": "Progetti Compose",
    "docker.composeHint":
      "Progetti riportati da `docker compose ls`. Le azioni di orchestrazione (up/down/restart) non sono ancora disponibili qui.",
    "docker.composeName": "Progetto",
    "docker.composeStatus": "Stato",
    "docker.composeConfigFiles": "File di configurazione",
    "docker.composeEmpty": "Nessun progetto Compose su questo host.",
    "docker.composeUnavailable": "Il plugin Compose non è installato su questo host.",
    "docker.composeNeedsSudo":
      "Il motore ha rifiutato la richiesta. Attiva sudo nelle impostazioni del motore e riprova.",
    "docker.composeLoadFailed": "Impossibile caricare i progetti Compose: {error}",
    "docker.composeVersion": "Compose {version}",
  },
  ja: {
    "docker.viewCompose": "Compose",
    "docker.composeTitle": "Compose プロジェクト",
    "docker.composeHint":
      "`docker compose ls` が返すプロジェクトです。オーケストレーション操作（up/down/restart）は未対応です。",
    "docker.composeName": "プロジェクト",
    "docker.composeStatus": "状態",
    "docker.composeConfigFiles": "設定ファイル",
    "docker.composeEmpty": "このホストに Compose プロジェクトはありません。",
    "docker.composeUnavailable": "このホストには Compose プラグインがありません。",
    "docker.composeNeedsSudo":
      "エンジンが要求を拒否しました。エンジン設定で sudo を有効にして再試行してください。",
    "docker.composeLoadFailed": "Compose プロジェクトを読み込めませんでした: {error}",
    "docker.composeVersion": "Compose {version}",
  },
  "pt-BR": {
    "docker.viewCompose": "Compose",
    "docker.composeTitle": "Projetos Compose",
    "docker.composeHint":
      "Projetos retornados por `docker compose ls`. Ações de orquestração (up/down/restart) ainda não estão disponíveis aqui.",
    "docker.composeName": "Projeto",
    "docker.composeStatus": "Status",
    "docker.composeConfigFiles": "Arquivos de configuração",
    "docker.composeEmpty": "Nenhum projeto Compose neste host.",
    "docker.composeUnavailable": "O plugin Compose não está instalado neste host.",
    "docker.composeNeedsSudo":
      "O motor recusou a solicitação. Ative o sudo nas configurações do motor e tente novamente.",
    "docker.composeLoadFailed": "Não foi possível carregar os projetos Compose: {error}",
    "docker.composeVersion": "Compose {version}",
  },
  "zh-CN": {
    "docker.viewCompose": "Compose",
    "docker.composeTitle": "Compose 项目",
    "docker.composeHint":
      "此处列出 `docker compose ls` 报告的项目；编排操作（up/down/restart）尚未接入。",
    "docker.composeName": "项目",
    "docker.composeStatus": "状态",
    "docker.composeConfigFiles": "配置文件",
    "docker.composeEmpty": "该主机上没有 Compose 项目。",
    "docker.composeUnavailable": "该主机未安装 Compose 插件。",
    "docker.composeNeedsSudo": "引擎拒绝了请求。请在引擎设置中启用 sudo 后重试。",
    "docker.composeLoadFailed": "加载 Compose 项目失败：{error}",
    "docker.composeVersion": "Compose {version}",
  },
  "zh-TW": {
    "docker.viewCompose": "Compose",
    "docker.composeTitle": "Compose 專案",
    "docker.composeHint":
      "此處列出 `docker compose ls` 回報的專案；編排操作（up/down/restart）尚未接入。",
    "docker.composeName": "專案",
    "docker.composeStatus": "狀態",
    "docker.composeConfigFiles": "設定檔",
    "docker.composeEmpty": "此主機上沒有 Compose 專案。",
    "docker.composeUnavailable": "此主機未安裝 Compose 外掛。",
    "docker.composeNeedsSudo": "引擎拒絕了請求。請在引擎設定中啟用 sudo 後重試。",
    "docker.composeLoadFailed": "載入 Compose 專案失敗：{error}",
    "docker.composeVersion": "Compose {version}",
  },
};
