import { describe, expect, it } from "vitest";
import { formatDuration, formatRecordedAt } from "./recordingFormat";

// 回放时长/录制时间格式化（自 useRecording 纯搬移）：录制列表与回放条共用，
// 边界是负数、跨小时与非法 startedAt。

describe("formatDuration", () => {
  it("formats sub-hour durations as MM:SS with zero padding", () => {
    expect(formatDuration(0)).toBe("00:00");
    expect(formatDuration(5)).toBe("00:05");
    expect(formatDuration(65)).toBe("01:05");
    expect(formatDuration(3599)).toBe("59:59");
  });

  it("formats hour-scale durations as H:MM:SS", () => {
    expect(formatDuration(3600)).toBe("1:00:00");
    expect(formatDuration(3661)).toBe("1:01:01");
    expect(formatDuration(36000)).toBe("10:00:00");
  });

  it("rounds fractional seconds and clamps negative input to zero", () => {
    expect(formatDuration(59.6)).toBe("01:00");
    expect(formatDuration(-4)).toBe("00:00");
  });
});

describe("formatRecordedAt", () => {
  it("returns an empty string when the recording start is unknown", () => {
    expect(formatRecordedAt()).toBe("");
    expect(formatRecordedAt(0)).toBe("");
  });

  it("renders the epoch-seconds start in the local locale", () => {
    const startedAt = 1_700_000_000;
    expect(formatRecordedAt(startedAt)).toBe(new Date(startedAt * 1000).toLocaleString());
  });
});
