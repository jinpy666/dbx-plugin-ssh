// 串口波特率与表单配置解析（issue #363）：单一真相源，对齐 sidecar
// `serial_session::checked_baud_rate` 与 `serial_config.rs` 的 50..=4_000_000 范围。

export const SERIAL_BAUD_MIN = 50;
export const SERIAL_BAUD_MAX = 4_000_000;
export const DEFAULT_SERIAL_BAUD = 115_200;

export const SERIAL_BAUD_PRESETS = [
  9600,
  19200,
  38400,
  57600,
  115200,
  230400,
  460800,
  921600,
  1500000,
  2000000,
] as const;

export interface StoredSerialConfig {
  portName?: string;
  baudRate?: number;
  dataBits?: "7" | "8";
  parity?: "none" | "even" | "odd";
  stopBits?: "1" | "2";
  backspaceMode?: "del" | "ctrl_h";
}

/**
 * 严格解析串口波特率：接受安全正整数或纯数字字符串，且必须落在 50..=4_000_000。
 * 拒绝小数、负数、尾随非数字字符及越界值。
 */
export function parseSerialBaudRate(value: unknown): number | undefined {
  let parsed: number;
  if (typeof value === "number") {
    parsed = value;
  } else if (typeof value === "string") {
    const trimmed = value.trim();
    if (!/^\d+$/.test(trimmed)) return undefined;
    parsed = Number(trimmed);
  } else {
    return undefined;
  }
  return Number.isSafeInteger(parsed) && parsed >= SERIAL_BAUD_MIN && parsed <= SERIAL_BAUD_MAX
    ? parsed
    : undefined;
}

/**
 * 解析连接表单中的串口波特率：`serial_baud === "custom"` 时仅消费
 * `serial_baud_custom`；其余值直接解析 `serial_baud`（兼容所有预设与任意合法整数，
 * 且忽略用户改回预设后表单中残留的旧 custom 值）。
 */
export function resolveSerialBaudRate(baudField: unknown, customBaudField?: unknown): number | undefined {
  if (typeof baudField === "string" && baudField.trim().toLowerCase() === "custom") {
    return parseSerialBaudRate(customBaudField);
  }
  return parseSerialBaudRate(baudField);
}

/** 解析 sidecar `connection/protocol` 回传的 `serial` 表单配置对象。 */
export function parseStoredSerialConfig(raw: unknown): StoredSerialConfig | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  const portName = typeof obj.portName === "string" && obj.portName.trim() ? obj.portName.trim() : undefined;
  const baudRate = parseSerialBaudRate(obj.baudRate);
  const dataBits = obj.dataBits === "7" ? "7" : obj.dataBits === "8" ? "8" : undefined;
  const parity = obj.parity === "even" || obj.parity === "odd" || obj.parity === "none" ? obj.parity : undefined;
  const stopBits = obj.stopBits === "1" ? "1" : obj.stopBits === "2" ? "2" : undefined;
  const backspaceMode = obj.backspaceMode === "ctrl_h" ? "ctrl_h" : obj.backspaceMode === "del" ? "del" : undefined;
  if (!portName && baudRate === undefined && !dataBits && !parity && !stopBits && !backspaceMode) {
    return undefined;
  }
  return { portName, baudRate, dataBits, parity, stopBits, backspaceMode };
}
