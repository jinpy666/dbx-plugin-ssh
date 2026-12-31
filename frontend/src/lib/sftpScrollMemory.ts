/**
 * 每目录滚动位置记忆（进程内 LRU）：记住用户在某个连接某个目录里滚到的
 * 位置，返回该目录时恢复。key = (namespace, path)——namespace 由调用方给
 * （连接 id，回退会话 id），避免不同主机同名路径串味。
 *
 * 上限 200 条：逛几百个目录后按最久未访问淘汰，内存占用有界；纯逻辑无
 * DOM 依赖，滚动位置由列表 composable 负责写入/读取。
 */
export const SFTP_SCROLL_MEMORY_LIMIT = 200;

export interface SftpScrollMemory {
  get(namespace: string, path: string): number | undefined;
  set(namespace: string, path: string, top: number): void;
  delete(namespace: string, path: string): void;
  clear(): void;
  size(): number;
}

export function createSftpScrollMemory(limit = SFTP_SCROLL_MEMORY_LIMIT): SftpScrollMemory {
  const entries = new Map<string, number>();
  const cap = Math.max(1, Math.floor(limit));
  const keyOf = (namespace: string, path: string) => `${namespace}\u0000${path}`;
  return {
    get(namespace, path) {
      const key = keyOf(namespace, path);
      if (!entries.has(key)) return undefined;
      const value = entries.get(key) ?? 0;
      // 命中后移到队尾：Map 的插入序就是 LRU 序。
      entries.delete(key);
      entries.set(key, value);
      return value;
    },
    set(namespace, path, top) {
      if (!Number.isFinite(top) || top < 0) return;
      const key = keyOf(namespace, path);
      entries.delete(key);
      entries.set(key, Math.round(top));
      while (entries.size > cap) {
        const oldest = entries.keys().next().value;
        if (oldest === undefined) break;
        entries.delete(oldest);
      }
    },
    delete(namespace, path) {
      entries.delete(keyOf(namespace, path));
    },
    clear() {
      entries.clear();
    },
    size() {
      return entries.size;
    },
  };
}
