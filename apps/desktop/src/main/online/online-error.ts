import type { OnlineErrorCode } from "../../shared/online-progress";

/** 联机失败在产生处携带稳定错误码；`detail` 只含连接状态与计数，不含 SDP、候选地址或凭证。 */
export class OnlineError extends Error {
  readonly code: OnlineErrorCode;
  readonly detail: string;
  constructor(code: OnlineErrorCode, message: string, detail = message) {
    super(message);
    this.name = "OnlineError";
    this.code = code;
    this.detail = detail;
  }
}
