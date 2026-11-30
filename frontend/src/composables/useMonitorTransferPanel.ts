// 监控面板的互传编排壳（DESIGN_MONITOR_PANEL §13.5）：对话框/传输中心开合 +
// useMonitorTransfer。把面板里的状态机收在一处，面板只保留按钮与挂载。
import { ref } from "vue";
import { useMonitorTransfer } from "./useMonitorTransfer";
import type { RelayStartInput } from "../lib/hostTransfer";

interface TransferPanelApi {
  invoke(method: string, params?: unknown): Promise<unknown>;
  onEvent?(listener: (event: unknown) => void): () => void;
}

export function useMonitorTransferPanel(options: {
  api: TransferPanelApi;
  t: (key: string) => string;
}) {
  const transfer = useMonitorTransfer({ api: options.api, t: options.t });
  const dialogOpen = ref(false);
  const centerOpen = ref(false);
  const initialSourceId = ref<string | undefined>(undefined);

  function openDialog(sourceId?: string): void {
    initialSourceId.value = sourceId;
    dialogOpen.value = true;
  }

  function closeDialog(): void {
    dialogOpen.value = false;
  }

  function openCenter(): void {
    centerOpen.value = true;
    transfer.startPolling();
    void transfer.refresh();
    void transfer.loadHistory();
  }

  function closeCenter(): void {
    centerOpen.value = false;
    transfer.stopPolling();
  }

  async function submit(input: RelayStartInput): Promise<void> {
    const result = await transfer.startRelay(input);
    if (result) {
      dialogOpen.value = false;
      openCenter();
    }
  }

  function start(): void {
    transfer.startPolling();
  }

  function dispose(): void {
    transfer.dispose();
  }

  return {
    ...transfer,
    dialogOpen,
    centerOpen,
    initialSourceId,
    openDialog,
    closeDialog,
    openCenter,
    closeCenter,
    submit,
    start,
    dispose,
  };
}
