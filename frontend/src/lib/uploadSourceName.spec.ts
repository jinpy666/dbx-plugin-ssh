// uploadSource 最终远端名解析（W06）：首次解析走同名策略；随后按批次内
// reserved 集合让位（含远端解析后的名字）——同批两个条目都可能探测到「不
// 存在」并解析到同一个远端名，后写覆盖前写。让位后的新名再按策略解析一次，
// 避免撞上远端已有项；duplicatePreCheckedAbsent / resume 跳过对应步骤。

import { describe, expect, it, vi } from "vitest";
import { resolveUploadTargetName } from "./uploadSourceName";

describe("resolveUploadTargetName", () => {
  it("uses the policy-resolved name for a fresh upload", async () => {
    const resolve = vi.fn(async (name: string) => ({ name: `${name}.resolved`, proceed: true, prechecked: true }));
    await expect(resolveUploadTargetName("a.txt", "/srv", undefined, {}, resolve)).resolves.toEqual({ proceed: true, name: "a.txt.resolved" });
    expect(resolve).toHaveBeenCalledWith("a.txt", "/srv", undefined);
  });

  it("skips the first policy probe when duplicatePreCheckedAbsent is set", async () => {
    const resolve = vi.fn(async (name: string) => ({ name, proceed: true, prechecked: true }));
    await expect(resolveUploadTargetName("a.txt", "/srv", undefined, { duplicatePreCheckedAbsent: true }, resolve)).resolves.toEqual({ proceed: true, name: "a.txt" });
    expect(resolve).not.toHaveBeenCalled();
  });

  it("propagates a declined duplicate prompt as proceed=false", async () => {
    const resolve = vi.fn(async () => ({ name: "a.txt", proceed: false, prechecked: false }));
    await expect(resolveUploadTargetName("a.txt", "/srv", undefined, {}, resolve)).resolves.toEqual({ proceed: false, name: "a.txt" });
  });

  it("yields a name already reserved by the batch and resolves the yielding name again", async () => {
    const reserved = new Set(["a.txt"]);
    const resolve = vi.fn(async (name: string) => ({ name, proceed: true, prechecked: true }));
    await expect(resolveUploadTargetName("a.txt", "/srv", undefined, { reserved }, resolve)).resolves.toEqual({ proceed: true, name: "a (1).txt" });
    // 首次探测原名，让位后按让位名再解析一次。
    expect(resolve.mock.calls.map(([name]) => name)).toEqual(["a.txt", "a (1).txt"]);
    expect(reserved.has("a (1).txt")).toBe(true);
  });

  it("does not double-yield when the policy resolver returns the reserved name", async () => {
    const reserved = new Set(["a.txt"]);
    const resolve = vi.fn(async (name: string) => ({ name, proceed: true, prechecked: true }));
    await expect(resolveUploadTargetName("a.txt", "/srv", undefined, { reserved, duplicatePreCheckedAbsent: true }, resolve)).resolves.toEqual({ proceed: true, name: "a (1).txt" });
    expect(resolve).toHaveBeenCalledTimes(1);
  });

  it("reserves the policy-renamed result when it differs from the yielding name", async () => {
    const reserved = new Set(["a.txt"]);
    const resolve = vi.fn(async (name: string) => ({ name: name === "a (1).txt" ? "a (1) (2).txt" : name, proceed: true, prechecked: true }));
    await expect(resolveUploadTargetName("a.txt", "/srv", undefined, { reserved, duplicatePreCheckedAbsent: true }, resolve)).resolves.toEqual({ proceed: true, name: "a (1) (2).txt" });
    expect(reserved.has("a (1) (2).txt")).toBe(true);
  });

  it("passes forceAskDuplicates through to the resolver", async () => {
    const resolve = vi.fn(async (name: string) => ({ name, proceed: true, prechecked: true }));
    await resolveUploadTargetName("a.txt", "/srv", undefined, { forceAskDuplicates: true }, resolve);
    expect(resolve).toHaveBeenCalledWith("a.txt", "/srv", { forceAskDuplicates: true });
  });

  it("passes batchToken through even without forceAskDuplicates", async () => {
    const resolve = vi.fn(async (name: string) => ({ name, proceed: true, prechecked: true }));
    await resolveUploadTargetName("a.txt", "/srv", undefined, { batchToken: 7 }, resolve);
    expect(resolve).toHaveBeenCalledWith("a.txt", "/srv", { batchToken: 7 });
  });

  it("skips resolution and reservation for resume uploads", async () => {
    const reserved = new Set(["a.txt"]);
    const resolve = vi.fn(async (name: string) => ({ name, proceed: true, prechecked: true }));
    await expect(resolveUploadTargetName("a.txt", "/srv", { taskId: "t", remotePath: "/srv/a.txt" }, { reserved }, resolve)).resolves.toEqual({ proceed: true, name: "a.txt" });
    expect(resolve).not.toHaveBeenCalled();
  });
});
