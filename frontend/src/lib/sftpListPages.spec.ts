import { describe, expect, it, vi } from "vitest";
import { fetchAllSftpListEntries, type SftpListPageCursor, type SftpListPageResponse } from "./sftpListPages";

describe("fetchAllSftpListEntries (issue #365)", () => {
  it("returns single-frame responses with one call and zero extra overhead", async () => {
    const invoke = vi.fn(async (): Promise<SftpListPageResponse<string>> => ({ entries: ["a", "b"] }));
    const result = await fetchAllSftpListEntries(invoke);
    expect(result).toEqual({ entries: ["a", "b"], stale: false });
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(invoke).toHaveBeenCalledWith(undefined);
  });

  it("collects all pages until nextOffset disappears", async () => {
    const calls: Array<SftpListPageCursor | undefined> = [];
    const invoke = vi.fn(async (cursor?: SftpListPageCursor): Promise<SftpListPageResponse<number>> => {
      calls.push(cursor);
      if (!cursor) return { entries: [0, 1], listingId: "lst-1", nextOffset: 2, totalCount: 5 };
      if (cursor.offset === 2) return { entries: [2, 3], listingId: "lst-1", nextOffset: 4, totalCount: 5 };
      return { entries: [4], totalCount: 5 };
    });

    const result = await fetchAllSftpListEntries(invoke);
    expect(result).toEqual({ entries: [0, 1, 2, 3, 4], stale: false });
    expect(calls).toEqual([
      undefined,
      { listingId: "lst-1", offset: 2 },
      { listingId: "lst-1", offset: 4 },
    ]);
  });

  it("stops paging immediately when superseded (isCurrent returns false)", async () => {
    let current = true;
    const invoke = vi.fn(async (cursor?: SftpListPageCursor): Promise<SftpListPageResponse<number>> => {
      if (!cursor) {
        return { entries: [1, 2], listingId: "lst-2", nextOffset: 2, totalCount: 10 };
      }
      current = false;
      return { entries: [3, 4], listingId: "lst-2", nextOffset: 4, totalCount: 10 };
    });

    const result = await fetchAllSftpListEntries(invoke, { isCurrent: () => current });
    expect(result).toEqual({ entries: [], stale: true });
    expect(invoke).toHaveBeenCalledTimes(2);
  });

  it("tolerates empty and malformed responses", async () => {
    const empty = await fetchAllSftpListEntries(async () => null);
    expect(empty).toEqual({ entries: [], stale: false });
  });

  // 评审补测（#365）：取不齐必须报错——静默返回部分条目会被上层当成完整目录。
  it("rejects a non-advancing cursor instead of returning a silently truncated list", async () => {
    const stuck = vi.fn(async (): Promise<SftpListPageResponse<number>> => ({
      entries: [1],
      listingId: "stuck",
      nextOffset: 1,
    }));
    // 第 1 页 nextOffset=1 → 第 2 页再回 nextOffset=1（未前进）→ 立刻停止且报错。
    await expect(fetchAllSftpListEntries(stuck)).rejects.toThrow(/Directory listing incomplete: received 2 entries/);
    expect(stuck).toHaveBeenCalledTimes(2);
  });

  it("rejects when the server declares more entries than were delivered", async () => {
    const short = vi.fn(async (cursor?: SftpListPageCursor): Promise<SftpListPageResponse<number>> =>
      cursor ? { entries: [3, 4], totalCount: 10 } : { entries: [1, 2], listingId: "lst-3", nextOffset: 2, totalCount: 10 },
    );
    // 末页提前丢了 nextOffset 却没凑满 totalCount。
    await expect(fetchAllSftpListEntries(short)).rejects.toThrow(/Directory listing incomplete: received 4 of 10 entries/);
  });

  it("rejects when the page budget runs out before the listing ends", async () => {
    let served = 0;
    const endless = vi.fn(async (): Promise<SftpListPageResponse<number>> => {
      served += 1;
      return { entries: [served], listingId: "endless", nextOffset: served + 1 };
    });
    // 首页 + 2 页续页后预算用尽，而服务端仍在给 nextOffset。
    await expect(fetchAllSftpListEntries(endless, { maxPages: 3 })).rejects.toThrow(/Directory listing incomplete: received 3 entries/);
    expect(endless).toHaveBeenCalledTimes(3);
  });
});
