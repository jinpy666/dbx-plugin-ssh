import { describe, expect, it } from "vitest";
import {
  DEFAULT_LIST_COLUMN_ORDER,
  reorderSftpColumn,
  sanitizeSftpColumnOrder,
  type SftpListColumn,
} from "./sftpEntries";

describe("sanitizeSftpColumnOrder", () => {
  it("falls back to the default order for missing or invalid payloads", () => {
    expect(sanitizeSftpColumnOrder(undefined)).toEqual(DEFAULT_LIST_COLUMN_ORDER);
    expect(sanitizeSftpColumnOrder("name,size")).toEqual(DEFAULT_LIST_COLUMN_ORDER);
    expect(sanitizeSftpColumnOrder({ order: ["name"] })).toEqual(DEFAULT_LIST_COLUMN_ORDER);
  });

  it("keeps a valid custom order and drops unknown/duplicate entries", () => {
    expect(sanitizeSftpColumnOrder(["size", "name", "bogus", "size", "modified"])).toEqual([
      "size",
      "name",
      "modified",
      "kind",
      "owner",
      "group",
    ]);
  });

  it("appends columns missing from old records in default order", () => {
    expect(sanitizeSftpColumnOrder(["kind", "name"])).toEqual([
      "kind",
      "name",
      "modified",
      "size",
      "owner",
      "group",
    ]);
  });
});

describe("reorderSftpColumn", () => {
  const base: SftpListColumn[] = ["name", "modified", "size", "kind"];

  it("moves a column before or after the target", () => {
    expect(reorderSftpColumn(base, "kind", "name", "before")).toEqual(["kind", "name", "modified", "size"]);
    expect(reorderSftpColumn(base, "kind", "modified", "after")).toEqual(["name", "modified", "kind", "size"]);
    expect(reorderSftpColumn(base, "name", "size", "after")).toEqual(["modified", "size", "name", "kind"]);
  });

  it("does not mutate the source array", () => {
    const copy = [...base];
    reorderSftpColumn(base, "size", "modified", "before");
    expect(base).toEqual(copy);
  });

  it("returns an unchanged copy for same, unknown or missing columns", () => {
    expect(reorderSftpColumn(base, "size", "size", "before")).toEqual(base);
    expect(reorderSftpColumn(base, "bogus" as SftpListColumn, "size", "before")).toEqual(base);
    expect(reorderSftpColumn(base, "size", "bogus" as SftpListColumn, "before")).toEqual(base);
  });
});
