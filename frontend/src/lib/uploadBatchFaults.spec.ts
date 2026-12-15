// 上传批次致命错误判定（uploadBatchFaults.isFatalUploadCause）单测：两类
// 条件的分界——致命（会话丢失/断连、鉴权失败）停止整批派发；普通单项失败
// 与用户取消只结算当前项，批次继续。

import { describe, expect, it } from "vitest";
import { isFatalUploadCause } from "./uploadBatchFaults";

describe("isFatalUploadCause (batch stop vs per-item tolerance)", () => {
  it("treats a lost session as fatal regardless of the error shape", () => {
    expect(isFatalUploadCause(new Error("anything"), false)).toBe(true);
    expect(isFatalUploadCause(undefined, false)).toBe(true);
  });

  it("treats authentication failures as fatal while the session check is alive", () => {
    expect(isFatalUploadCause(new Error("SSH authentication failed"), true)).toBe(true);
    expect(isFatalUploadCause(new Error("ssh: permission denied (auth)"), true)).toBe(true);
  });

  it("recognises the sidecar's real session-loss and closed-transfer wording as fatal", () => {
    expect(isFatalUploadCause(new Error("SSH session was not found or expired"), true)).toBe(true);
    expect(isFatalUploadCause(new Error("Transfer was aborted because the session closed"), true)).toBe(true);
    expect(isFatalUploadCause(new Error("DBX SSH session closed"), true)).toBe(true);
    expect(isFatalUploadCause(new Error("SSH connection reset by peer"), true)).toBe(true);
    expect(isFatalUploadCause(new Error("connection refused"), true)).toBe(true);
  });

  it("treats a dead connected flag (session still set) as fatal", () => {
    // 调用方把 connected.value !== false && sessionId 作为 sessionAlive 传入；
    // connected=false 时哪怕 session 对象还在，批次也必须停止。
    expect(isFatalUploadCause(new Error("ordinary failure"), false)).toBe(true);
  });

  it("keeps ordinary per-item failures non-fatal (batch continues)", () => {
    expect(isFatalUploadCause(new Error("sftp: open failed: permission denied"), true)).toBe(false);
    expect(isFatalUploadCause(new Error("extract stalled"), true)).toBe(false);
    expect(isFatalUploadCause(new Error("local short read"), true)).toBe(false);
    expect(isFatalUploadCause(new Error("no space left on device"), true)).toBe(false);
    expect(isFatalUploadCause(new Error("permission denied"), true)).toBe(false);
    expect(isFatalUploadCause("string cause", true)).toBe(false);
  });

  it("keeps user cancellation non-fatal: the item settles, the batch continues", () => {
    expect(isFatalUploadCause(Object.assign(new Error("cancelled"), { code: "transfer-cancelled" }), true)).toBe(false);
  });
});
