/**
 * SFTP / sudo 目录列表自动续页（issue #365）。
 *
 * 常规目录（序列化 ≤ 4 MiB）单帧返回 `{ entries }`，无 `listingId` / `nextOffset`，
 * 本函数只调用一次、零额外开销；超过单页预算的超大目录（如 5w 文件）由 sidecar
 * 缓存快照并随响应返回 `listingId` 与 `nextOffset`，本函数透明循环取齐余页后拼接，
 * 绕开宿主与 sidecar 的 8 MiB JSON 帧硬上限，同时 100% 兼容不分页的旧 sidecar 与 mock。
 *
 * 取不齐就抛错，绝不静默返回部分结果：残缺的目录列表会被当成完整数据去操作。
 */

export interface SftpListPageResponse<T> {
  entries?: T[];
  listingId?: string;
  nextOffset?: number;
  totalCount?: number;
}

export interface SftpListPageCursor {
  listingId: string;
  offset: number;
}

const DEFAULT_MAX_LIST_PAGES = 256;

function finiteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value ? value : undefined;
}

export async function fetchAllSftpListEntries<T>(
  invokePage: (cursor?: SftpListPageCursor) => Promise<SftpListPageResponse<T> | null | undefined>,
  options: {
    isCurrent?: () => boolean;
    maxPages?: number;
  } = {},
): Promise<{ entries: T[]; stale: boolean }> {
  const isCurrent = options.isCurrent ?? (() => true);
  const maxPages = Math.max(1, options.maxPages ?? DEFAULT_MAX_LIST_PAGES);

  const first = await invokePage(undefined);
  if (!isCurrent()) return { entries: [], stale: true };

  const firstRows = Array.isArray(first?.entries) ? first.entries : [];
  let listingId = nonEmptyString(first?.listingId);
  let nextOffset = finiteNumber(first?.nextOffset);
  const expected = finiteNumber(first?.totalCount);

  const all: T[] = [...firstRows];
  // 服务端是否明确示意「已到末页」；循环因页数上限或偏移不前进而提前退出时为 false。
  let complete = listingId === undefined || nextOffset === undefined;
  let lastOffset = 0;
  for (let page = 1; page < maxPages && listingId && nextOffset !== undefined; page += 1) {
    if (nextOffset <= lastOffset) break;
    lastOffset = nextOffset;
    const next = await invokePage({ listingId, offset: nextOffset });
    if (!isCurrent()) return { entries: [], stale: true };
    if (Array.isArray(next?.entries)) {
      for (const row of next.entries) all.push(row);
    }
    listingId = nonEmptyString(next?.listingId);
    nextOffset = finiteNumber(next?.nextOffset);
    if (listingId === undefined || nextOffset === undefined) complete = true;
  }

  if (!complete || (expected !== undefined && all.length < expected)) {
    throw new Error(
      `Directory listing incomplete: received ${all.length}${expected !== undefined ? ` of ${expected}` : ""} entries; please refresh`,
    );
  }
  return { entries: all, stale: false };
}
