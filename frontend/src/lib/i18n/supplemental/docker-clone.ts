// 增量文案表：Docker 容器复制（duplicate）。
// 键走 supplemental 平铺 dotted key 合并，七语键集由 workbench.spec.ts 校验。

const en = {
  "docker.actionClone": "Duplicate",
  "docker.cloneTitle": "Duplicate container",
  "docker.cloneSubtitle": "Create a stopped copy from the source container's image, command, environment, user, working directory and restart policy.",
  "docker.cloneName": "New name",
  "docker.cloneNamePlaceholder": "container-copy",
  "docker.cloneSubmit": "Duplicate",
  "docker.cloneEmpty": "Enter a container name",
  "docker.cloneHint": "Ports, mounts, networks, privileged settings and writable-layer changes are not copied; Compose identity labels are excluded.",
};

const es = {
  "docker.actionClone": "Duplicar",
  "docker.cloneTitle": "Duplicar contenedor",
  "docker.cloneSubtitle": "Crea una copia detenida con la imagen, el comando, el entorno, el usuario, el directorio de trabajo y la política de reinicio del contenedor de origen.",
  "docker.cloneName": "Nuevo nombre",
  "docker.cloneNamePlaceholder": "contenedor-copia",
  "docker.cloneSubmit": "Duplicar",
  "docker.cloneEmpty": "Introduce un nombre de contenedor",
  "docker.cloneHint": "No se copian puertos, montajes, redes, privilegios ni cambios de la capa de escritura; las etiquetas de identidad de Compose se excluyen.",
};

const it = {
  "docker.actionClone": "Duplica",
  "docker.cloneTitle": "Duplica contenitore",
  "docker.cloneSubtitle": "Crea una copia arrestata con immagine, comando, ambiente, utente, directory di lavoro e criterio di riavvio del contenitore di origine.",
  "docker.cloneName": "Nuovo nome",
  "docker.cloneNamePlaceholder": "contenitore-copia",
  "docker.cloneSubmit": "Duplica",
  "docker.cloneEmpty": "Inserisci un nome per il contenitore",
  "docker.cloneHint": "Porte, mount, reti, privilegi e modifiche al layer scrivibile non vengono copiati; le etichette di identità Compose sono escluse.",
};

const ja = {
  "docker.actionClone": "複製",
  "docker.cloneTitle": "コンテナを複製",
  "docker.cloneSubtitle": "元コンテナのイメージ・コマンド・環境変数・ユーザー・作業ディレクトリ・再起動ポリシーから、停止状態のコピーを作成します。",
  "docker.cloneName": "新しい名前",
  "docker.cloneNamePlaceholder": "container-copy",
  "docker.cloneSubmit": "複製",
  "docker.cloneEmpty": "コンテナ名を入力してください",
  "docker.cloneHint": "ポート・マウント・ネットワーク・特権設定・書き込みレイヤーの変更はコピーされません。Compose の識別ラベルは除外されます。",
};

const ptBR = {
  "docker.actionClone": "Duplicar",
  "docker.cloneTitle": "Duplicar contêiner",
  "docker.cloneSubtitle": "Cria uma cópia parada com a imagem, o comando, o ambiente, o usuário, o diretório de trabalho e a política de reinício do contêiner de origem.",
  "docker.cloneName": "Novo nome",
  "docker.cloneNamePlaceholder": "contêiner-cópia",
  "docker.cloneSubmit": "Duplicar",
  "docker.cloneEmpty": "Informe um nome de contêiner",
  "docker.cloneHint": "Portas, montagens, redes, privilégios e alterações da camada gravável não são copiados; os rótulos de identidade do Compose são excluídos.",
};

const zhCN = {
  "docker.actionClone": "复制",
  "docker.cloneTitle": "复制容器",
  "docker.cloneSubtitle": "以源容器的镜像、命令、环境变量、用户、工作目录与重启策略创建一个停止状态的副本。",
  "docker.cloneName": "新名称",
  "docker.cloneNamePlaceholder": "container-copy",
  "docker.cloneSubmit": "复制",
  "docker.cloneEmpty": "请输入容器名称",
  "docker.cloneHint": "不会复制端口、挂载、网络、特权设置与可写层改动；Compose 身份标签会被排除。",
};

const zhTW = {
  "docker.actionClone": "複製",
  "docker.cloneTitle": "複製容器",
  "docker.cloneSubtitle": "以來源容器的映像、命令、環境變數、使用者、工作目錄與重新啟動策略建立一個停止狀態的副本。",
  "docker.cloneName": "新名稱",
  "docker.cloneNamePlaceholder": "container-copy",
  "docker.cloneSubmit": "複製",
  "docker.cloneEmpty": "請輸入容器名稱",
  "docker.cloneHint": "不會複製連接埠、掛載、網路、特權設定與可寫層變更；Compose 身分標籤會被排除。",
};

export const dockerCloneMessages: Record<string, Record<string, string>> = {
  en,
  es,
  it,
  ja,
  "pt-BR": ptBR,
  "zh-CN": zhCN,
  "zh-TW": zhTW,
};
