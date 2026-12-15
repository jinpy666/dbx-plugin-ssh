// 上传批次致命错误判定（W06）：区分「整批停止」（会话丢失/断连、鉴权失败）
// 与「逐项容错」（普通单项失败、用户取消）。
import { classifyConnectError } from "./connectError";
import { isSessionGoneError } from "./terminalReconnect";

/** sidecar 真实断连/会话丢失文案（terminal.rs / transfer_registry.rs /
 * leases.rs）与常见传输层断开措辞。 */
const SESSION_CLOSED_PATTERN = /SSH session was not found|No live SSH session is attached to this workbench|Transfer was aborted because the session closed|DBX SSH session closed|conn(?:ection)? (?:closed|lost|reset|aborted)|broken pipe|not connected/i;

/** 鉴权类致命文案：排除 SFTP/解包等普通操作的 permission denied（属单项失败）。 */
const AUTH_FATAL_PATTERN = /authentication|auth(?:entication)? (?:failed|rejected)|unable to authenticate|no supported authentication|permission denied \(publickey/i;

export function isFatalUploadCause(cause: unknown, sessionAlive: boolean): boolean {
  if (!sessionAlive) return true;
  if (isSessionGoneError(cause)) return true;
  const message = cause instanceof Error ? cause.message : String(cause ?? "");
  if (SESSION_CLOSED_PATTERN.test(message)) return true;
  const kind = classifyConnectError(message);
  if (!kind) return false;
  if (kind === "auth") {
    if (AUTH_FATAL_PATTERN.test(message)) return true;
    return /\bssh\b/i.test(message) && /permission denied|access denied/i.test(message) && !/\bsftp\b/i.test(message);
  }
  // dns / refused / hostKey / timeout / network / keyFormat 都是连接级故障：
  // 整批无法继续，放行错误停止派发。
  return true;
}
