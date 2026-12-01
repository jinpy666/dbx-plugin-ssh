import { describe, expect, it } from "vitest";
import {
  connectTimingRows,
  formatLatencyBadge,
  latencyLevel,
  latencyTitleKey,
  LATENCY_PLACEHOLDER,
  normalizeConnectTimings,
  normalizeLatencyRow,
} from "./connectionLatency";
import { workbenchMessageTable, type WorkbenchLocale } from "./i18n";

describe("normalizeLatencyRow", () => {
  it("accepts a well-formed ok row", () => {
    expect(normalizeLatencyRow({ connectionId: "c1", sessionId: "s1", state: "ok", rttMs: 12.3 })).toEqual({
      connectionId: "c1",
      sessionId: "s1",
      state: "ok",
      rttMs: 12.3,
    });
  });

  it("drops the number unless the state is ok (never show a stale 0 ms for a dead link)", () => {
    expect(normalizeLatencyRow({ connectionId: "c1", state: "disconnected", rttMs: 0 })?.rttMs).toBeNull();
    expect(normalizeLatencyRow({ connectionId: "c1", state: "timeout", rttMs: 5 })?.rttMs).toBeNull();
  });

  it("treats unknown states as a failed probe and rejects malformed rows", () => {
    expect(normalizeLatencyRow({ connectionId: "c1", state: "weird", rttMs: 3 })?.state).toBe("timeout");
    expect(normalizeLatencyRow(null)).toBeNull();
    expect(normalizeLatencyRow({ state: "ok", rttMs: 1 })).toBeNull();
    expect(normalizeLatencyRow({ connectionId: "c1", state: "ok", rttMs: -4 })?.rttMs).toBeNull();
    expect(normalizeLatencyRow({ connectionId: "c1", state: "ok", rttMs: Number.NaN })?.rttMs).toBeNull();
  });
});

describe("formatLatencyBadge / latencyLevel", () => {
  const ok = (rttMs: number) => ({ connectionId: "c", state: "ok" as const, rttMs });

  it("formats sub-10ms with one decimal, ms rounded, seconds above 1s", () => {
    expect(formatLatencyBadge(ok(3.46))).toBe("3.5 ms");
    expect(formatLatencyBadge(ok(48.4))).toBe("48 ms");
    expect(formatLatencyBadge(ok(1530))).toBe("1.5 s");
  });

  it("shows an em dash for every non-ok state and for missing rows", () => {
    expect(LATENCY_PLACEHOLDER).toBe("—");
    for (const state of ["timeout", "disconnected", "noTransport"] as const) {
      expect(formatLatencyBadge({ connectionId: "c", state, rttMs: null })).toBe("—");
      expect(latencyLevel({ connectionId: "c", state, rttMs: null })).toBe("none");
    }
    expect(formatLatencyBadge(undefined)).toBe("—");
    expect(latencyLevel(null)).toBe("none");
  });

  it("buckets colour levels at 100ms and 300ms", () => {
    expect(latencyLevel(ok(99))).toBe("good");
    expect(latencyLevel(ok(100))).toBe("warn");
    expect(latencyLevel(ok(299))).toBe("warn");
    expect(latencyLevel(ok(300))).toBe("bad");
  });

  it("maps each state to its own tooltip key", () => {
    expect(latencyTitleKey(ok(1))).toBe("latency.titleOk");
    expect(latencyTitleKey({ connectionId: "c", state: "timeout", rttMs: null })).toBe("latency.titleTimeout");
    expect(latencyTitleKey({ connectionId: "c", state: "disconnected", rttMs: null })).toBe("latency.titleDisconnected");
    expect(latencyTitleKey(undefined)).toBe("latency.titleNoTransport");
  });
});

describe("connect timings", () => {
  it("hides internal summary rows and uses atMs for parallel phases", () => {
    const rows = connectTimingRows(
      normalizeConnectTimings([
        { name: "tcp_kex_hostkey", tookMs: 200, atMs: 200 },
        { name: "auth", tookMs: 210, atMs: 640 },
        { name: "dial_auth_total", tookMs: 0, atMs: 640 },
        { name: "pty_shell_request", tookMs: 0, atMs: 741 },
        { name: "first_remote_output", tookMs: 0, atMs: 850 },
        { name: "future_phase", tookMs: 7, atMs: 900 },
      ]),
    );
    expect(rows.map((row) => row.name)).toEqual(["tcp_kex_hostkey", "auth", "first_remote_output", "future_phase"]);
    expect(rows[0]).toMatchObject({ valueMs: 200, parallel: false, labelKey: "connectTimings.tcp_kex_hostkey" });
    expect(rows[2]).toMatchObject({ valueMs: 850, parallel: true });
    // 未来新增的阶段没有文案 key：回退展示原始名，不崩溃。
    expect(rows[3]).toMatchObject({ labelKey: null, valueMs: 7 });
  });

  it("tolerates garbage from an older or newer sidecar", () => {
    expect(normalizeConnectTimings(undefined)).toEqual([]);
    expect(normalizeConnectTimings([null, 3, { name: "" }, { name: "x", tookMs: "no" }])).toEqual([
      { name: "x", tookMs: 0, atMs: 0 },
    ]);
  });

  it("every phase label key and latency key exists in all seven locales", () => {
    const locales: WorkbenchLocale[] = ["en", "es", "it", "ja", "pt-BR", "zh-CN", "zh-TW"];
    const keys = [
      "latency.titleOk",
      "latency.titleTimeout",
      "latency.titleDisconnected",
      "latency.titleNoTransport",
      "latency.autoHint",
      "connectTimings.title",
      "connectTimings.hint",
      "connectTimings.empty",
      "connectTimings.tookMs",
      "connectTimings.atMs",
      ...[
        "dns_resolve",
        "tcp_connect",
        "tcp_kex_hostkey",
        "auth_none_probe",
        "auth_key_decode",
        "auth_rsa_hash_probe",
        "auth",
        "channel_open",
        "first_remote_output",
        "shell_detect_done",
        "first_terminal_publish",
      ].map((name) => `connectTimings.${name}`),
    ];
    for (const locale of locales) {
      const table = workbenchMessageTable(locale);
      for (const key of keys) expect(table[key], `${locale}:${key}`).toBeTruthy();
    }
  });
});
