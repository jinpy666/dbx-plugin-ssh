// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { ref, type Ref } from "vue";
import { useOtpBindings } from "./useOtpBindings";
import type { OtpEntryView } from "../lib/otpPanel";

// OTP 连接绑定管理（自 OtpPanel 纯搬移）：内联绑定向导状态（下拉 pick /
// 手填 manual）与 bind/unbind RPC；绑定表由调用方持有。

const entry: OtpEntryView = {
  id: "entry-1",
  otpType: "totp",
  issuer: "ACME",
  username: "me",
  hasSecret: true,
  algorithm: "SHA1",
  digits: 6,
  period: 30,
  counter: null,
};

let invoke: ReturnType<typeof vi.fn>;
let showActionError: Mock<(cause: unknown) => void>;
let bindings: Ref<Record<string, string>>;

function mount() {
  return useOtpBindings({ bindings, showActionError: (cause: unknown) => showActionError(cause) });
}

beforeEach(() => {
  invoke = vi.fn();
  showActionError = vi.fn<(cause: unknown) => void>();
  bindings = ref<Record<string, string>>({});
  vi.stubGlobal("dbxPlugin", { invoke });
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("useOtpBindings bindEntry", () => {
  it("does nothing when neither the picker nor the manual field has an id", async () => {
    const { bindEntry, bindPick, bindManual } = mount();
    bindPick[entry.id] = "   ";
    bindManual[entry.id] = "";
    await bindEntry(entry);
    expect(invoke).not.toHaveBeenCalled();
    expect(bindings.value).toEqual({});
  });

  it("prefers the picker, trims the id, and records the binding", async () => {
    invoke.mockResolvedValue({ bound: true });
    const { bindEntry, bindPick, bindManual } = mount();
    bindPick[entry.id] = " conn-1 ";
    bindManual[entry.id] = "conn-2";
    await bindEntry(entry);
    expect(invoke).toHaveBeenCalledWith("otp/bind", { connectionId: "conn-1", entryId: entry.id });
    expect(bindings.value).toEqual({ "conn-1": entry.id });
    // 成功后清空两个输入。
    expect(bindPick[entry.id]).toBe("");
    expect(bindManual[entry.id]).toBe("");
  });

  it("falls back to the manual id when the picker is empty", async () => {
    invoke.mockResolvedValue({ bound: true });
    const { bindEntry, bindManual } = mount();
    bindManual[entry.id] = " conn-manual ";
    await bindEntry(entry);
    expect(invoke).toHaveBeenCalledWith("otp/bind", { connectionId: "conn-manual", entryId: entry.id });
    expect(bindings.value).toEqual({ "conn-manual": entry.id });
  });

  it("reports bind failures without touching the binding table", async () => {
    invoke.mockRejectedValue(new Error("denied"));
    const { bindEntry, bindPick } = mount();
    bindPick[entry.id] = "conn-1";
    await bindEntry(entry);
    expect(showActionError).toHaveBeenCalledTimes(1);
    expect(bindings.value).toEqual({});
    // 失败时保留输入，便于重试。
    expect(bindPick[entry.id]).toBe("conn-1");
  });
});

describe("useOtpBindings unbindConnection", () => {
  it("removes the binding only when the sidecar confirms it", async () => {
    bindings.value = { "conn-1": "entry-1", "conn-2": "entry-1" };
    invoke.mockResolvedValueOnce({ removed: true });
    const { unbindConnection } = mount();
    await unbindConnection("conn-1");
    expect(invoke).toHaveBeenCalledWith("otp/unbind", { connectionId: "conn-1" });
    expect(bindings.value).toEqual({ "conn-2": "entry-1" });

    invoke.mockResolvedValueOnce({ removed: false });
    await unbindConnection("conn-2");
    expect(bindings.value).toEqual({ "conn-2": "entry-1" });
  });

  it("reports unbind failures and keeps the table", async () => {
    bindings.value = { "conn-1": "entry-1" };
    invoke.mockRejectedValue(new Error("offline"));
    const { unbindConnection } = mount();
    await unbindConnection("conn-1");
    expect(showActionError).toHaveBeenCalledTimes(1);
    expect(bindings.value).toEqual({ "conn-1": "entry-1" });
  });
});

describe("useOtpBindings dropBindingsFor", () => {
  it("removes every connection pointing at the deleted entry", () => {
    bindings.value = { "conn-1": "entry-1", "conn-2": "entry-2", "conn-3": "entry-1" };
    const { dropBindingsFor } = mount();
    dropBindingsFor("entry-1");
    expect(bindings.value).toEqual({ "conn-2": "entry-2" });
  });

  it("leaves the table identity untouched when no connection points at the entry", () => {
    const { dropBindingsFor } = mount();
    bindings.value = { "conn-1": "entry-1" };
    const assigned = bindings.value;
    dropBindingsFor("entry-missing");
    expect(bindings.value).toBe(assigned);
  });
});
