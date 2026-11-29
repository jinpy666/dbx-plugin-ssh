// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { flushPromises } from "@vue/test-utils";
import { ref } from "vue";
import { useOtpCodes } from "./useOtpCodes";
import type { OtpEntryView } from "../lib/otpPanel";

// OTP 码引擎（自 OtpPanel 纯搬移）：按条目取码、批量取 TOTP、每秒倒计时与
// 到期自动拉新码、失败指数退避、reused 窗口语义。RPC 经 window.dbxPlugin
// 打桩，时间用 Date.now spy 控制（退避窗口判定读它）。

const entries = ref<OtpEntryView[]>([
  { id: "e1", otpType: "totp", issuer: "ACME", username: "me", hasSecret: true, algorithm: "SHA1", digits: 6, period: 30, counter: null },
  { id: "e2", otpType: "hotp", issuer: "ACME", username: "me", hasSecret: true, algorithm: "SHA1", digits: 6, period: 30, counter: 1 },
]);

let invoke: ReturnType<typeof vi.fn>;
let showActionError: Mock<(cause: unknown) => void>;

function mount() {
  return useOtpCodes({ entries, showActionError: (cause: unknown) => showActionError(cause) });
}

beforeEach(() => {
  entries.value = [
    { id: "e1", otpType: "totp", issuer: "ACME", username: "me", hasSecret: true, algorithm: "SHA1", digits: 6, period: 30, counter: null },
    { id: "e2", otpType: "hotp", issuer: "ACME", username: "me", hasSecret: true, algorithm: "SHA1", digits: 6, period: 30, counter: 1 },
  ];
  invoke = vi.fn();
  showActionError = vi.fn<(cause: unknown) => void>();
  vi.stubGlobal("dbxPlugin", { invoke });
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("useOtpCodes generateFor", () => {
  it("fetches a code for one entry and tracks the in-flight set", async () => {
    invoke.mockResolvedValue({ code: "123456", remainingSeconds: 24 });
    const { codes, generating, generateFor } = mount();

    const pending = generateFor(entries.value[0]!);
    expect(generating.has("e1")).toBe(true);
    expect(invoke).toHaveBeenCalledWith("otp/generate", { entryId: "e1" });
    await pending;

    expect(generating.has("e1")).toBe(false);
    expect(codes.e1).toEqual({ code: "123456", remaining: 24, reused: false });
    expect(showActionError).not.toHaveBeenCalled();
  });

  it("ignores a second request while the first is in flight", async () => {
    let resolveInvoke: (payload: unknown) => void = () => {};
    invoke.mockReturnValue(new Promise((resolve) => { resolveInvoke = resolve; }));
    const { generateFor } = mount();

    const first = generateFor(entries.value[0]!);
    const second = generateFor(entries.value[0]!);
    expect(invoke).toHaveBeenCalledTimes(1);
    resolveInvoke({ code: "111111", remainingSeconds: 10 });
    await Promise.all([first, second]);
    expect(invoke).toHaveBeenCalledTimes(1);
  });

  it("keeps the previous code on a reused window response", async () => {
    invoke.mockResolvedValueOnce({ code: "111111", remainingSeconds: 30 });
    const { codes, generateFor } = mount();
    await generateFor(entries.value[0]!);
    expect(codes.e1?.code).toBe("111111");

    invoke.mockResolvedValueOnce({ code: null, reused: true, remainingSeconds: 5 });
    await generateFor(entries.value[0]!);
    expect(codes.e1).toEqual({ code: "111111", remaining: 5, reused: true });
  });

  it("leaves state untouched when the payload cannot be parsed", async () => {
    invoke.mockResolvedValueOnce({ unexpected: true });
    const { codes, generating, generateFor } = mount();
    await generateFor(entries.value[0]!);
    expect(codes.e1).toBeUndefined();
    expect(generating.has("e1")).toBe(false);
  });

  it("reports failures and applies a backoff before the next automatic fetch", async () => {
    const now = vi.spyOn(Date, "now").mockReturnValue(1_000);
    const { codes, generateFor, tick } = mount();

    invoke.mockResolvedValueOnce({ code: "111111", remainingSeconds: 0 });
    await generateFor(entries.value[0]!);
    expect(codes.e1?.code).toBe("111111");

    invoke.mockRejectedValueOnce(new Error("sidecar offline"));
    await generateFor(entries.value[0]!);
    expect(showActionError).toHaveBeenCalledTimes(1);
    expect(showActionError.mock.calls[0]![0]).toBeInstanceOf(Error);

    // 退避窗口内 tick 不重试（避免每秒打一次失败 RPC）。
    tick();
    await flushPromises();
    expect(invoke).toHaveBeenCalledTimes(2);

    // 窗口过后 tick 自动拉新码。
    now.mockReturnValue(6_000);
    invoke.mockResolvedValueOnce({ code: "222222", remainingSeconds: 30 });
    tick();
    await flushPromises();
    expect(invoke).toHaveBeenCalledTimes(3);
    expect(codes.e1).toEqual({ code: "222222", remaining: 30, reused: false });
  });
});

describe("useOtpCodes batch and countdown", () => {
  it("generates only TOTP entries in the batch pass", async () => {
    invoke.mockImplementation(async (_method: string, params: { entryId: string }) => ({
      code: params.entryId === "e1" ? "111111" : "222222",
      remainingSeconds: 20,
    }));
    const { codes, generateAllTotp } = mount();
    await generateAllTotp();
    expect(invoke.mock.calls.map((call) => call[1].entryId)).toEqual(["e1"]);
    expect(codes.e1?.code).toBe("111111");
    expect(codes.e2).toBeUndefined();
  });

  it("decrements the countdown each tick and stops at zero", async () => {
    invoke.mockResolvedValueOnce({ code: "111111", remainingSeconds: 2 });
    const { codes, generateFor, tick } = mount();
    await generateFor(entries.value[0]!);
    expect(codes.e1?.remaining).toBe(2);
    tick();
    expect(codes.e1?.remaining).toBe(1);
    // 归零前不触发新请求。
    tick();
    expect(codes.e1?.remaining).toBe(0);
    expect(invoke).toHaveBeenCalledTimes(1);
  });

  it("triggers a new fetch when the countdown reaches zero", async () => {
    invoke.mockResolvedValueOnce({ code: "111111", remainingSeconds: 1 });
    const { codes, generateFor, tick } = mount();
    await generateFor(entries.value[0]!);
    tick(); // 1 → 0
    expect(codes.e1?.remaining).toBe(0);

    invoke.mockResolvedValueOnce({ code: "222222", remainingSeconds: 30 });
    tick(); // 0 → 自动拉新码
    await flushPromises();
    expect(invoke).toHaveBeenCalledTimes(2);
    expect(codes.e1).toEqual({ code: "222222", remaining: 30, reused: false });
  });

  it("forgets the code state when an entry is deleted", async () => {
    invoke.mockResolvedValueOnce({ code: "111111", remainingSeconds: 30 });
    const { codes, generateFor, forget } = mount();
    await generateFor(entries.value[0]!);
    expect(codes.e1).toBeDefined();
    forget("e1");
    expect(codes.e1).toBeUndefined();
  });
});
