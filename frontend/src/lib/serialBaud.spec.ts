import { describe, expect, it } from "vitest";
import {
  DEFAULT_SERIAL_BAUD,
  SERIAL_BAUD_MAX,
  SERIAL_BAUD_MIN,
  SERIAL_BAUD_PRESETS,
  parseSerialBaudRate,
  parseStoredSerialConfig,
  resolveSerialBaudRate,
} from "./serialBaud";

describe("serialBaud", () => {
  it("includes common high-speed embedded presets including 1500000", () => {
    expect(SERIAL_BAUD_PRESETS).toContain(115200);
    expect(SERIAL_BAUD_PRESETS).toContain(230400);
    expect(SERIAL_BAUD_PRESETS).toContain(460800);
    expect(SERIAL_BAUD_PRESETS).toContain(921600);
    expect(SERIAL_BAUD_PRESETS).toContain(1500000);
    expect(SERIAL_BAUD_PRESETS).toContain(2000000);
    expect(DEFAULT_SERIAL_BAUD).toBe(115200);
  });

  it("parses valid integer baud rates within documented bounds and rejects invalid input", () => {
    for (const good of [SERIAL_BAUD_MIN, 9600, 74880, 115200, 1500000, 3000000, SERIAL_BAUD_MAX]) {
      expect(parseSerialBaudRate(good)).toBe(good);
      expect(parseSerialBaudRate(String(good))).toBe(good);
      expect(parseSerialBaudRate(`  ${good}  `)).toBe(good);
    }
    for (const bad of [
      0,
      SERIAL_BAUD_MIN - 1,
      SERIAL_BAUD_MAX + 1,
      -115200,
      115200.5,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      "",
      "   ",
      "1500000abc",
      "1.5e6",
      "custom",
      null,
      undefined,
    ]) {
      expect(parseSerialBaudRate(bad), `bad=${String(bad)}`).toBeUndefined();
    }
  });

  it("resolves custom baud only when serial_baud is custom and ignores stale custom values on presets", () => {
    expect(resolveSerialBaudRate("1500000", 74880)).toBe(1500000);
    expect(resolveSerialBaudRate("115200", 1500000)).toBe(115200);
    expect(resolveSerialBaudRate("custom", 1500000)).toBe(1500000);
    expect(resolveSerialBaudRate("custom", "74880")).toBe(74880);
    expect(resolveSerialBaudRate("CUSTOM", "250000")).toBe(250000);
    expect(resolveSerialBaudRate("custom", "")).toBeUndefined();
    expect(resolveSerialBaudRate("custom", 49)).toBeUndefined();
    expect(resolveSerialBaudRate("custom", 4_000_001)).toBeUndefined();
    // 直接存储的非标合法数值也放行，避免硬编码白名单截断。
    expect(resolveSerialBaudRate("74880")).toBe(74880);
    expect(resolveSerialBaudRate(2_500_000)).toBe(2_500_000);
  });

  it("sanitizes stored serial config payloads from connection/protocol", () => {
    expect(parseStoredSerialConfig(null)).toBeUndefined();
    expect(parseStoredSerialConfig({})).toBeUndefined();
    expect(
      parseStoredSerialConfig({
        portName: " /dev/ttyUSB0 ",
        baudRate: 1_500_000,
        dataBits: "8",
        parity: "even",
        stopBits: "2",
        backspaceMode: "ctrl_h",
      }),
    ).toEqual({
      portName: "/dev/ttyUSB0",
      baudRate: 1_500_000,
      dataBits: "8",
      parity: "even",
      stopBits: "2",
      backspaceMode: "ctrl_h",
    });
    expect(
      parseStoredSerialConfig({
        portName: "COM3",
        baudRate: 9_999_999,
        dataBits: "9",
        parity: "mark",
      }),
    ).toEqual({
      portName: "COM3",
      baudRate: undefined,
      dataBits: undefined,
      parity: undefined,
      stopBits: undefined,
      backspaceMode: undefined,
    });
  });
});
