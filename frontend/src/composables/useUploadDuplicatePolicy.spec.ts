// 重复目标策略（P1-5 / issue #284）单测：ask 弹窗单槽互斥链、批量决策
// 「应用到全部」残留契约与覆盖策略免探测；文件夹冲突（W06）复用同一弹窗，
// 决策槽按 files/folders 分开；forceAskDuplicates（拖拽入口）失败关闭。
// @vitest-environment happy-dom（invoke 桩挂在 window.dbxPlugin 上）

import { ref } from "vue";
import { describe, expect, it, vi } from "vitest";
import { useUploadDuplicatePolicy } from "./useUploadDuplicatePolicy";

function mount(handlers: { exists?: boolean; existsError?: string; uniqueName?: string; uniqueError?: string } = {}, policyState: "rename" | "ask" | "overwrite" = "ask") {
  const invoke = vi.fn(async (method: string) => {
    if (method === "sftp/exists") {
      if (handlers.existsError) throw new Error(handlers.existsError);
      return { exists: handlers.exists ?? true };
    }
    if (method === "sftp/rename-unique") {
      if (handlers.uniqueError) throw new Error(handlers.uniqueError);
      return { name: handlers.uniqueName ?? "a(1).bin" };
    }
    return undefined;
  });
  (window as unknown as { dbxPlugin: { invoke: typeof invoke } }).dbxPlugin = { invoke };
  const policy = useUploadDuplicatePolicy({
    session: ref({ sessionId: "s1" }),
    transferDuplicateState: ref<"rename" | "ask" | "overwrite">(policyState),
    sudoUpload: () => false,
    joinRemote: (parent: string, name: string) => `${parent}/${name}`,
  });
  return { policy, invoke };
}

describe("useUploadDuplicatePolicy ask chain", () => {
  it("ask policy: unresolved prompt returns proceed=false without renaming", async () => {
    const { policy, invoke } = mount({ exists: true });
    const pending = policy.resolveUploadDuplicateName("a.bin", "/root");
    await vi.waitFor(() => expect(policy.uploadDuplicatePrompt.value).not.toBeNull());
    expect(policy.uploadDuplicatePrompt.value?.fileName).toBe("a.bin");
    policy.resolveUploadDuplicate(undefined);
    await expect(pending).resolves.toEqual({ name: "a.bin", proceed: false, prechecked: false });
    expect(invoke).toHaveBeenCalledTimes(1); // 只探测，未 rename
  });

  it("applyAll=overwrite persists the batch decision and skips later probes", async () => {
    const { policy, invoke } = mount({ exists: true });
    const first = policy.resolveUploadDuplicateName("a.bin", "/root");
    await vi.waitFor(() => expect(policy.uploadDuplicatePrompt.value).not.toBeNull());
    policy.uploadDuplicateApplyAll.value = true;
    policy.resolveUploadDuplicate("overwrite");
    await expect(first).resolves.toEqual({ name: "a.bin", proceed: true, prechecked: true });

    // 批次内第二文件：决策残留 → 直接放行，零探测。
    await expect(policy.resolveUploadDuplicateName("b.bin", "/root")).resolves.toEqual({ name: "b.bin", proceed: true, prechecked: true });
    expect(invoke).toHaveBeenCalledTimes(1);

    // 新批次开头清决策 → 重新询问。
    policy.resetBatchDecision();
    const second = policy.resolveUploadDuplicateName("c.bin", "/root");
    await vi.waitFor(() => expect(policy.uploadDuplicatePrompt.value).not.toBeNull());
    policy.resolveUploadDuplicate(undefined);
    await expect(second).resolves.toEqual({ name: "c.bin", proceed: false, prechecked: false });
    expect(invoke).toHaveBeenCalledTimes(2);
  });

  it("serializes concurrent asks: the later ask occupies the slot only after the first settles", async () => {
    const { policy } = mount({ exists: true, uniqueName: "a(1).bin" });
    const first = policy.resolveUploadDuplicateName("a.bin", "/root");
    const second = policy.resolveUploadDuplicateName("b.bin", "/root");
    await vi.waitFor(() => expect(policy.uploadDuplicatePrompt.value).not.toBeNull());
    expect(policy.uploadDuplicatePrompt.value?.fileName).toBe("a.bin");
    policy.resolveUploadDuplicate("rename");
    await expect(first).resolves.toEqual({ name: "a(1).bin", proceed: true, prechecked: true });
    // 先问结算后，后问才占槽（后到者不再顶掉先问的 resolve）。
    await vi.waitFor(() => expect(policy.uploadDuplicatePrompt.value?.fileName).toBe("b.bin"));
    policy.resolveUploadDuplicate(undefined);
    await expect(second).resolves.toEqual({ name: "b.bin", proceed: false, prechecked: false });
  });

  it("same-batch concurrent duplicates only ask once after applyAll overwrite (r1 #4)", async () => {
    const { policy, invoke } = mount({ exists: true });
    const token = policy.resetBatchDecision();
    const first = policy.resolveUploadDuplicateName("a.bin", "/root", { batchToken: token });
    const second = policy.resolveUploadDuplicateName("b.bin", "/root", { batchToken: token });
    await vi.waitFor(() => expect(policy.uploadDuplicatePrompt.value?.fileName).toBe("a.bin"));
    policy.uploadDuplicateApplyAll.value = true;
    policy.resolveUploadDuplicate("overwrite");
    await expect(first).resolves.toEqual({ name: "a.bin", proceed: true, prechecked: true });
    // 同批后到者排队后复查槽值：已确立覆盖，不再弹第二个窗。
    await expect(second).resolves.toEqual({ name: "b.bin", proceed: true, prechecked: true });
    expect(policy.uploadDuplicatePrompt.value).toBeNull();
    expect(invoke.mock.calls.map(([method]) => method)).toEqual(["sftp/exists", "sftp/exists"]);
  });

  it("keeps concurrent batch decisions isolated by batchToken (r1 #4)", async () => {
    const { policy, invoke } = mount({ exists: true });
    const tokenA = policy.resetBatchDecision();
    const first = policy.resolveUploadDuplicateName("a.bin", "/root", { batchToken: tokenA });
    await vi.waitFor(() => expect(policy.uploadDuplicatePrompt.value?.fileName).toBe("a.bin"));
    policy.uploadDuplicateApplyAll.value = true;
    policy.resolveUploadDuplicate("overwrite");
    await expect(first).resolves.toEqual({ name: "a.bin", proceed: true, prechecked: true });

    // 新批次 B 另起 token：A 的覆盖决策仍对 A 生效，但 B 必须重新询问。
    const tokenB = policy.resetBatchDecision();
    invoke.mockClear();
    await expect(policy.resolveUploadDuplicateName("c.bin", "/root", { batchToken: tokenA })).resolves.toEqual({ name: "c.bin", proceed: true, prechecked: true });
    expect(invoke).not.toHaveBeenCalled();

    const second = policy.resolveUploadDuplicateName("d.bin", "/root", { batchToken: tokenB });
    await vi.waitFor(() => expect(policy.uploadDuplicatePrompt.value?.fileName).toBe("d.bin"));
    policy.resolveUploadDuplicate(undefined);
    await expect(second).resolves.toEqual({ name: "d.bin", proceed: false, prechecked: false });
    expect(invoke.mock.calls.map(([method]) => method)).toEqual(["sftp/exists"]);
  });
});

describe("useUploadDuplicatePolicy policy shortcuts", () => {
  it("overwrite policy skips the exists probe entirely (issue #284)", async () => {
    const { policy, invoke } = mount({ exists: true }, "overwrite");
    await expect(policy.resolveUploadDuplicateName("a.bin", "/root")).resolves.toEqual({ name: "a.bin", proceed: true, prechecked: true });
    expect(invoke).not.toHaveBeenCalled();
  });

  it("rename policy probes rename-unique on the server", async () => {
    const { policy } = mount({ exists: true, uniqueName: "a(1).bin" }, "rename");
    await expect(policy.resolveUploadDuplicateName("a.bin", "/root")).resolves.toEqual({ name: "a(1).bin", proceed: true, prechecked: true });
  });
});

describe("useUploadDuplicatePolicy guards", () => {
  it("passes through without a session", async () => {
    const policy = useUploadDuplicatePolicy({
      session: ref(undefined),
      transferDuplicateState: ref<"rename" | "ask" | "overwrite">("ask"),
      sudoUpload: () => false,
      joinRemote: (parent: string, name: string) => `${parent}/${name}`,
    });
    await expect(policy.resolveUploadDuplicateName("a.bin", "/root")).resolves.toEqual({ name: "a.bin", proceed: true, prechecked: false });
  });

  it("passes through when the target does not exist", async () => {
    const { policy, invoke } = mount({ exists: false });
    await expect(policy.resolveUploadDuplicateName("a.bin", "/root")).resolves.toEqual({ name: "a.bin", proceed: true, prechecked: true });
    expect(invoke).toHaveBeenCalledTimes(1);
  });
});

describe("useUploadDuplicatePolicy folder conflicts (W06)", () => {
  it("applyAll on a folder conflict settles later folder conflicts without re-asking", async () => {
    const { policy, invoke } = mount({ exists: true });
    const first = policy.askFolderConflict("photos", "/root/photos");
    await vi.waitFor(() => expect(policy.uploadDuplicatePrompt.value?.fileName).toBe("photos"));
    policy.uploadDuplicateApplyAll.value = true;
    policy.resolveUploadDuplicate("overwrite");
    await expect(first).resolves.toBe("overwrite");

    // 同批第二个同名文件夹：沿用决策（askFolderConflict 只查槽，不探测）。
    await expect(policy.askFolderConflict("photos2", "/root/photos2")).resolves.toBe("overwrite");
    expect(invoke).toHaveBeenCalledTimes(0);
  });

  it("keeps file and folder decisions in separate slots", async () => {
    const { policy } = mount({ exists: true });
    // 文件冲突确立「应用到本批=覆盖」后，文件夹冲突仍要单独询问。
    const file = policy.resolveUploadDuplicateName("a.bin", "/root");
    await vi.waitFor(() => expect(policy.uploadDuplicatePrompt.value?.fileName).toBe("a.bin"));
    policy.uploadDuplicateApplyAll.value = true;
    policy.resolveUploadDuplicate("overwrite");
    await expect(file).resolves.toEqual({ name: "a.bin", proceed: true, prechecked: true });

    const folder = policy.askFolderConflict("photos", "/root/photos");
    await vi.waitFor(() => expect(policy.uploadDuplicatePrompt.value?.fileName).toBe("photos"));
    policy.resolveUploadDuplicate(undefined);
    await expect(folder).resolves.toBeUndefined();
  });

  it("cancel (no applyAll) does not write the folder slot: later folders ask again", async () => {
    const { policy } = mount({ exists: true });
    const first = policy.askFolderConflict("photos", "/root/photos");
    await vi.waitFor(() => expect(policy.uploadDuplicatePrompt.value).not.toBeNull());
    policy.resolveUploadDuplicate(undefined);
    await expect(first).resolves.toBeUndefined();

    const second = policy.askFolderConflict("photos2", "/root/photos2");
    await vi.waitFor(() => expect(policy.uploadDuplicatePrompt.value?.fileName).toBe("photos2"));
    policy.resolveUploadDuplicate("rename");
    await expect(second).resolves.toBe("rename");
  });

  it("keeps folder decisions isolated per batch token (r1 #4)", async () => {
    const { policy } = mount({ exists: true });
    const tokenA = policy.resetBatchDecision();
    const first = policy.askFolderConflict("photos", "/root/photos", tokenA);
    await vi.waitFor(() => expect(policy.uploadDuplicatePrompt.value?.fileName).toBe("photos"));
    policy.uploadDuplicateApplyAll.value = true;
    policy.resolveUploadDuplicate("overwrite");
    await expect(first).resolves.toBe("overwrite");

    const tokenB = policy.resetBatchDecision();
    const second = policy.askFolderConflict("photos", "/root/photos", tokenB);
    await vi.waitFor(() => expect(policy.uploadDuplicatePrompt.value?.fileName).toBe("photos"));
    expect(policy.uploadDuplicatePrompt.value).not.toBeNull();
    policy.resolveUploadDuplicate(undefined);
    await expect(second).resolves.toBeUndefined();
  });

  it("resetBatchDecision clears the folder decision with the file decision", async () => {
    const { policy } = mount({ exists: true });
    const first = policy.askFolderConflict("photos", "/root/photos");
    await vi.waitFor(() => expect(policy.uploadDuplicatePrompt.value).not.toBeNull());
    policy.uploadDuplicateApplyAll.value = true;
    policy.resolveUploadDuplicate("rename");
    await expect(first).resolves.toBe("rename");

    policy.resetBatchDecision();
    const second = policy.askFolderConflict("photos2", "/root/photos2");
    await vi.waitFor(() => expect(policy.uploadDuplicatePrompt.value?.fileName).toBe("photos2"));
    policy.resolveUploadDuplicate(undefined);
    await expect(second).resolves.toBeUndefined();
  });
});

describe("useUploadDuplicatePolicy forceAskDuplicates (W06, drop lane)", () => {
  it("asks even under the overwrite policy", async () => {
    const { policy } = mount({ exists: true }, "overwrite");
    const pending = policy.resolveUploadDuplicateName("a.bin", "/root", { forceAskDuplicates: true });
    await vi.waitFor(() => expect(policy.uploadDuplicatePrompt.value).not.toBeNull());
    policy.resolveUploadDuplicate("overwrite");
    await expect(pending).resolves.toEqual({ name: "a.bin", proceed: true, prechecked: true });
  });

  it("fails closed when the exists probe throws instead of overwriting blindly", async () => {
    const { policy } = mount({ existsError: "stat failed" });
    await expect(policy.resolveUploadDuplicateName("a.bin", "/root", { forceAskDuplicates: true })).rejects.toThrow("stat failed");
  });

  it("keeps the legacy lenient fallback for non-forced lanes on exists probe errors", async () => {
    const { policy } = mount({ existsError: "stat failed" }, "rename");
    await expect(policy.resolveUploadDuplicateName("a.bin", "/root")).resolves.toEqual({ name: "a.bin", proceed: true, prechecked: false });
  });

  it("fails closed when rename-unique throws under forceAsk or explicit rename (r1 #3)", async () => {
    const forced = mount({ exists: true, uniqueError: "rename-unique failed" });
    const forcedPending = forced.policy.resolveUploadDuplicateName("a.bin", "/root", { forceAskDuplicates: true });
    await vi.waitFor(() => expect(forced.policy.uploadDuplicatePrompt.value).not.toBeNull());
    forced.policy.resolveUploadDuplicate("rename");
    await expect(forcedPending).rejects.toThrow("rename-unique failed");

    const explicit = mount({ exists: true, uniqueError: "rename-unique failed" });
    const pending = explicit.policy.resolveUploadDuplicateName("a.bin", "/root");
    await vi.waitFor(() => expect(explicit.policy.uploadDuplicatePrompt.value).not.toBeNull());
    explicit.policy.resolveUploadDuplicate("rename");
    await expect(pending).rejects.toThrow("rename-unique failed");

    const policyRename = mount({ exists: true, uniqueError: "rename-unique failed" }, "rename");
    await expect(policyRename.policy.resolveUploadDuplicateName("a.bin", "/root")).rejects.toThrow("rename-unique failed");
  });
});
