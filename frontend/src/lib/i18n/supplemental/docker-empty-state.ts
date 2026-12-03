// 增量文案表：Docker 容器列表空状态（无容器 / 筛选无结果）的说明行。
// 键走 supplemental 平铺 dotted key 合并，七语键集与占位符由 workbench.spec.ts
// 与 i18nKeyReferences.spec.ts 双向校验；合并顺序见 i18n.ts。

export const dockerEmptyStateMessages: Record<string, Record<string, string>> = {
  en: {
    "docker.emptyHint": "No containers on this host yet. New containers appear here automatically.",
    "docker.noMatchHint": "Clear the search or switch the filter to see all containers.",
  },
  es: {
    "docker.emptyHint": "Esta máquina aún no tiene contenedores. Los nuevos aparecerán aquí automáticamente.",
    "docker.noMatchHint": "Borra la búsqueda o cambia el filtro para ver todos los contenedores.",
  },
  it: {
    "docker.emptyHint": "Questo host non ha ancora contenitori. I nuovi appariranno qui automaticamente.",
    "docker.noMatchHint": "Cancella la ricerca o cambia il filtro per vedere tutti i contenitori.",
  },
  ja: {
    "docker.emptyHint": "このホストにはまだコンテナがありません。作成するとここに自動的に表示されます。",
    "docker.noMatchHint": "検索をクリアするか、フィルターを切り替えてください。",
  },
  "pt-BR": {
    "docker.emptyHint": "Este host ainda não tem contêineres. Novos contêineres aparecerão aqui automaticamente.",
    "docker.noMatchHint": "Limpe a pesquisa ou alterne o filtro para ver todos os contêineres.",
  },
  "zh-CN": {
    "docker.emptyHint": "此主机上还没有容器；创建容器后会自动出现在这里。",
    "docker.noMatchHint": "清空搜索或切换筛选后重试。",
  },
  "zh-TW": {
    "docker.emptyHint": "此主機上還沒有容器；建立容器後會自動顯示在這裡。",
    "docker.noMatchHint": "清除搜尋或切換篩選後再試。",
  },
};
