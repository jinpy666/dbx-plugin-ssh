import { describe, expect, it } from "vitest";
import {
  QUARANTINE_IDLE_MS,
  QUARANTINE_MAX_MS,
  beginAbortQuarantine,
  looksLikeShellPromptFrame,
  quarantineVerdict,
} from "./zmodemAbortQuarantine";

const ZDLE = 0x18;

function bytes(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

describe("looksLikeShellPromptFrame", () => {
  it("accepts clean text whose last line ends like a shell prompt", () => {
    expect(looksLikeShellPromptFrame(bytes("[ops@web-01 logs]$ "))).toBe(true);
    expect(looksLikeShellPromptFrame(bytes("sz: stopped\r\nroot@host:~# "))).toBe(true);
    expect(looksLikeShellPromptFrame(bytes("\x1b[?2004huser@host ~ % "))).toBe(true);
    expect(looksLikeShellPromptFrame(bytes("日志已写完\r\njumper@bastion> "))).toBe(true);
  });

  it("rejects frames carrying ZMODEM framing or other C0 controls", () => {
    expect(looksLikeShellPromptFrame(Uint8Array.from([0x2a, 0x2a, ZDLE, 0x42, 0x30, 0x38]))).toBe(false);
    expect(looksLikeShellPromptFrame(Uint8Array.from([0x41, 0x42, 0x00, 0x43]))).toBe(false);
    expect(looksLikeShellPromptFrame(Uint8Array.from([ZDLE, ZDLE, ZDLE, ZDLE, ZDLE, ZDLE, ZDLE, ZDLE, 0x08]))).toBe(false);
  });

  it("rejects empty, oversized and non-prompt text frames", () => {
    expect(looksLikeShellPromptFrame(new Uint8Array(0))).toBe(false);
    expect(looksLikeShellPromptFrame(new Uint8Array(4097).fill(0x41))).toBe(false);
    expect(looksLikeShellPromptFrame(bytes("    at org.springframework.web.filter.OncePerRequestFilter.doFilter(OncePerRequestFilter.java:117)\r\n"))).toBe(false);
  });
});

describe("quarantineVerdict", () => {
  it("drops frames and keeps the idle window rolling while the peer keeps sending", () => {
    const state = beginAbortQuarantine(1000);
    expect(quarantineVerdict(state, 1000, bytes("log line\r\n"))).toBe("drop");
    expect(state.idleDeadline).toBe(1000 + QUARANTINE_IDLE_MS);
    expect(quarantineVerdict(state, 1000 + QUARANTINE_IDLE_MS - 1, bytes("more\r\n"))).toBe("drop");
    expect(state.idleDeadline).toBe(1000 + 2 * QUARANTINE_IDLE_MS - 1);
  });

  it("releases once the output has been idle for the grace window", () => {
    const state = beginAbortQuarantine(0);
    quarantineVerdict(state, 10, bytes("data\r\n"));
    expect(quarantineVerdict(state, 10 + QUARANTINE_IDLE_MS, bytes("later\r\n"))).toBe("release");
  });

  it("releases on a prompt-like frame so the next command echo is not swallowed", () => {
    const state = beginAbortQuarantine(0);
    expect(quarantineVerdict(state, 5, bytes("data\r\n"))).toBe("drop");
    expect(quarantineVerdict(state, 6, bytes("[root@host ~]# "))).toBe("release");
  });

  it("never holds output longer than the hard deadline", () => {
    const state = beginAbortQuarantine(0);
    let now = 0;
    for (; now < QUARANTINE_MAX_MS; now += QUARANTINE_IDLE_MS - 1) {
      expect(quarantineVerdict(state, now, bytes("data\r\n"))).toBe("drop");
    }
    expect(quarantineVerdict(state, QUARANTINE_MAX_MS, bytes("data\r\n"))).toBe("release");
  });

  it("a ZDLE-bearing frame never releases early, prompt-like tail or not", () => {
    const state = beginAbortQuarantine(0);
    const frame = Uint8Array.from([ZDLE, 0x6b, 0x01, 0x02, ...bytes("]\r\n[ops@web-01 logs]$ ")]);
    expect(quarantineVerdict(state, 1, frame)).toBe("drop");
  });

  it("releases on a new transfer's ZRQINIT so an immediate retry is detected", () => {
    // 起始帧带 ZDLE，提示符判定永不匹配；不显式放行就会吞掉重试。
    const state = beginAbortQuarantine(0);
    expect(quarantineVerdict(state, 1, bytes("residual\r\n"))).toBe("drop");
    const zrqinit = Uint8Array.from([
      0x2a, 0x2a, ZDLE, 0x42, ...Array.from("00000000000000", (char) => char.charCodeAt(0)), 0x0d, 0x8a,
    ]);
    expect(quarantineVerdict(state, 2, zrqinit)).toBe("release");
  });
});
