// 进程内终端外观变更广播（零依赖叶子模块，避免偏好持久化与宿主外观合成环引用）。
//
// 设置弹窗 / 工具条调色板 / Ctrl+滚轮缩放在同一 webview 内写穿 pluginStore 时，
// 未必改动 documentElement 属性（如 backgroundSource="host" 下换 ANSI 配色、
// 仅改字号/字体族/光标形态/行高）。容器 PTY 与容器日志流的 xterm 订阅本总线后，
// 可在同一帧就地刷新主题与字号，无需重开面板。

const listeners = new Set<() => void>();

export function notifyTerminalAppearanceBus(): void {
  for (const listener of [...listeners]) {
    try {
      listener();
    } catch {
      // 单个监听器异常不得中断其余面板刷新。
    }
  }
}

export function subscribeTerminalAppearanceBus(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
