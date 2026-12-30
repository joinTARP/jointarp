export type OnlineStage =
  | "service"
  | "coordinator"
  | "ice"
  | "waiting"
  | "signaling"
  | "connecting"
  | "channels"
  | "authenticating"
  | "approval"
  | "connected";

export type OnlineProgress = { stage: OnlineStage; startedAt: number; detail?: string };

export type DisconnectReason = "kicked" | "host_closed" | "network";

/** 访客自动重连进度；`nextAttemptAt` 为空表示正在尝试。时间均为本机毫秒时间戳。 */
export type ReconnectStatus = {
  attempt: number;
  nextAttemptAt: number | null;
  giveUpAt: number;
};

export type ModuleSyncProgress = {
  completed: number;
  total: number;
  bytes: number;
  totalBytes: number;
};

export type OnlineErrorCode =
  | "HANDSHAKE_TIMEOUT"
  | "HOST_NEGOTIATION_TIMEOUT"
  | "COORDINATOR_TIMEOUT"
  | "PEER_DISCONNECTED"
  | "HOST_IDENTITY_MISMATCH";

export type OnlineDiagnosticData = {
  code: OnlineErrorCode;
  detail: string;
};
