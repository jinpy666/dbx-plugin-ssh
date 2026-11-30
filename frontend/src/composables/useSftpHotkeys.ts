import { ref, type Ref } from "vue";
import { isApplePlatform } from "../lib/terminalInteraction";
import { defaultSftpHotkeys, loadSftpHotkeys, persistSftpHotkeys, sanitizeSftpHotkeys, type SftpHotkeyBindings } from "../lib/sftpHotkeys";

/**
 * SFTP 面板快捷键的进程内单例（issue #337）：App 面板派发与设置页编辑器共享同一
 * 份响应式绑定表，免去 SettingsDialog 的 props/emit 穿线（App.vue 巨型单文件，
 * 尽量不加接线）。持久化走 pluginStore（键 ssh-sftp-hotkeys，已登记水合白名单）。
 *
 * 惰性初始化：main.ts 在挂载前 await pluginStore.ready，首个使用方（App setup）
 * 一定晚于水合；模块加载期读取会拿到未水合的空值。
 */
const applePlatform = isApplePlatform();
let shared: Ref<SftpHotkeyBindings> | undefined;

function bindingsRef(): Ref<SftpHotkeyBindings> {
  shared ??= ref(loadSftpHotkeys(applePlatform)) as Ref<SftpHotkeyBindings>;
  return shared;
}

export function useSftpHotkeys() {
  const sftpHotkeys = bindingsRef();
  function update(next: SftpHotkeyBindings) {
    const clean = sanitizeSftpHotkeys(next, applePlatform);
    sftpHotkeys.value = clean;
    persistSftpHotkeys(clean);
  }
  function resetAll() {
    update(defaultSftpHotkeys(applePlatform));
  }
  return { sftpHotkeys, applePlatform, update, resetAll };
}
