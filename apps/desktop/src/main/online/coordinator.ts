import { z } from "zod";

import type { OnlineStage } from "../../shared/online-progress";
import type { NativePeer, PeerSignal } from "./native-peer";
import { OnlineError } from "./online-error";

const credentialSchema = z.object({
  code: z.string().regex(/^\d{6}$/),
  hostToken: z.string().regex(/^[a-f0-9]{64}$/),
});
const guestSchema = z.object({ guestToken: z.string().regex(/^[a-f0-9]{64}$/) });
const iceSchema = z.object({
  iceServers: z.array(z.object({ urls: z.union([z.string(), z.array(z.string())]) })).max(16),
});

/** 公开协调协议 v1 的入站消息；未列出的类型（如心跳回执）忽略。 */
const welcomeSchema = z.object({
  type: z.literal("welcome"),
  protocolVersion: z.literal(1),
  peerId: z.string(),
  peers: z.array(z.string()).max(16),
  pending: z.array(z.string()).max(16).optional(),
  approved: z.boolean(),
});
const inboundSchema = z.discriminatedUnion("type", [
  welcomeSchema,
  z.object({ type: z.literal("peer-joined"), peerId: z.string().regex(/^[a-f0-9-]{36}$/) }),
  z.object({ type: z.literal("approved") }),
  z.object({ type: z.literal("signal"), from: z.string(), data: z.unknown() }),
  z.object({ type: z.literal("room-closed") }),
  z.object({ type: z.literal("rejected") }),
  z.object({ type: z.literal("error"), error: z.unknown().optional() }),
]);
type Inbound = z.infer<typeof inboundSchema>;
/** 信令正文只含一份描述或一个候选；SDP 与候选内容由 NativePeer 的 `signalSchema` 再次限制。 */
const signalDataSchema = z.union([
  z.object({
    description: z.object({ type: z.enum(["offer", "answer"]), sdp: z.string() }),
    candidate: z.null().optional(),
  }),
  z.object({
    candidate: z.object({ candidate: z.string(), sdpMid: z.string().nullish() }),
    description: z.null().optional(),
  }),
]);

export function coordinatorUrl(value: string) {
  const url = new URL(value);
  if (
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    url.pathname !== "/" ||
    (url.protocol !== "https:" &&
      !(url.protocol === "http:" && ["127.0.0.1", "[::1]"].includes(url.hostname)))
  )
    throw Error("协调服务需要 HTTPS 地址（本机开发可使用回环 HTTP）");
  return url.origin;
}

export interface CoordinatorTimingOptions {
  heartbeatMs?: number;
  pingIntervalMs?: number;
  pongTimeoutMs?: number;
  reconnectWindowMs?: number;
  reconnectBackoffMs?: number[];
  connectTimeoutMs?: number;
}

const DEFAULT_TIMING = {
  heartbeatMs: 60_000,
  pingIntervalMs: 25_000,
  pongTimeoutMs: 10_000,
  /** 房主持续退避重连，直到协调房间失效（401/404、room-closed）或停止联机；访客自动重连依赖它。 */
  reconnectWindowMs: Number.POSITIVE_INFINITY,
  reconnectBackoffMs: [1_000, 2_000, 4_000, 8_000, 15_000],
  connectTimeoutMs: 10_000,
};

export type CoordinatorOptions = {
  base: string;
  /** 新建的加密连接；房主交给 RoomHost，访客交给建连调用方。 */
  onPeer: (peer: NativePeer) => void;
  /** 指定时不向协调服务请求 ICE 配置。 */
  iceServers?: string[];
  onProgress?: (stage: OnlineStage) => void;
  onStateChange?: () => void;
  timing?: CoordinatorTimingOptions;
};

const RECONNECTING_ERROR = "协调连接已断开，正在尝试重连；现有直连仍可继续";
const DISCONNECTED_ERROR = "协调连接已断开，现有直连仍可继续；新玩家需要重新开放房间";

/** 协调失败；`status` 为 HTTP 状态，`terminal` 表示不再重连。 */
export class CoordinatorError extends Error {
  readonly terminal: boolean;
  readonly status?: number;
  constructor(message: string, options?: { terminal?: boolean; status?: number }) {
    super(message);
    this.name = "CoordinatorError";
    this.terminal = options?.terminal ?? false;
    this.status = options?.status;
  }
}

function rejectStatus(event: Event): number | undefined {
  const message =
    "message" in event && typeof event.message === "string"
      ? event.message
      : "error" in event && event.error instanceof Error
        ? event.error.message
        : "";
  const match = message.match(/(?:status code|server response)[:\s]+(\d{3})/i);
  return match ? Number(match[1]) : undefined;
}

/** 一次 WebSocket 连接尝试；关闭后由 `Coordinator` 决定是否重连。 */
type Session = {
  socket: WebSocket;
  reconnect: boolean;
  settled: boolean;
  closed: boolean;
  handshakeStatus?: number;
  timer?: ReturnType<typeof setTimeout>;
  resolve: () => void;
  reject: (error: Error) => void;
};

/** 仅实现公开协调协议；游戏数据不会通过该连接发送。 */
export class Coordinator {
  readonly peers = new Map<string, NativePeer>();
  private socket?: WebSocket;
  private heartbeat?: ReturnType<typeof setInterval>;
  private pingTimer?: ReturnType<typeof setInterval>;
  private pongTimer?: ReturnType<typeof setTimeout>;
  private reconnectTimer?: ReturnType<typeof setTimeout>;
  private reconnectDeadline?: number;
  private reconnectAttempt = 0;
  private reconnectInFlight = false;
  private lastPongAt = 0;
  private connectedOnce = false;
  private terminalDisconnect = false;
  private stopped = false;
  private lastStateKey = "false|false|";
  private ice: string[] = [];
  private tail: Promise<void> = Promise.resolve();
  private readonly timing: Required<CoordinatorTimingOptions>;
  readonly base: string;
  online = false;
  error?: string;
  onStateChange?: () => void;
  get reconnecting(): boolean {
    return (
      !this.stopped &&
      !this.terminalDisconnect &&
      !this.online &&
      (this.reconnectTimer !== undefined || this.reconnectInFlight)
    );
  }
  private emitStateChange() {
    const key = `${this.online}|${this.reconnecting}|${this.error ?? ""}`;
    if (key === this.lastStateKey) return;
    this.lastStateKey = key;
    this.onStateChange?.();
  }
  private constructor(
    private readonly options: CoordinatorOptions,
    readonly code: string,
    private readonly token: string,
    private readonly host: boolean,
  ) {
    this.base = options.base;
    this.timing = { ...DEFAULT_TIMING, ...options.timing };
    this.onStateChange = options.onStateChange;
  }
  private async http(path: string, method: string, body?: unknown) {
    const response = await fetch(`${this.base}${path}`, {
      method,
      redirect: "error",
      headers: { Authorization: `Bearer ${this.token}`, "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(8000),
    });
    if (!response.ok)
      throw new CoordinatorError(`协调服务请求失败（${response.status}）`, {
        status: response.status,
      });
    return response.json();
  }
  /** 申请临时房间码并以房主身份连接；协调服务断开后持续重连，直到房间失效或停止。 */
  static create(options: CoordinatorOptions) {
    const base = coordinatorUrl(options.base);
    return Coordinator.open({ ...options, base }, `${base}/v1/rooms`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ protocolVersion: 1 }),
      failure: (status) => `无法开放互联网房间（${status}）`,
      credentials: (value) => {
        const credentials = credentialSchema.parse(value);
        return { code: credentials.code, token: credentials.hostToken, host: true };
      },
    });
  }
  /** 以访客身份加入房间码；房间码失效时错误的 `status` 为协调服务返回的状态。 */
  static join(options: CoordinatorOptions & { code: string }) {
    const base = coordinatorUrl(options.base);
    const { code } = options;
    if (!/^\d{6}$/.test(code)) throw Error("请输入六位房间码");
    return Coordinator.open({ ...options, base }, `${base}/v1/rooms/${code}/join`, {
      method: "POST",
      failure: (status) => `无法加入，请检查房间码与房主网络（${status}）`,
      credentials: (value) => ({ code, token: guestSchema.parse(value).guestToken, host: false }),
    });
  }
  private static async open(
    options: CoordinatorOptions,
    url: string,
    request: {
      method: string;
      headers?: Record<string, string>;
      body?: string;
      failure: (status: number) => string;
      credentials: (value: unknown) => { code: string; token: string; host: boolean };
    },
  ) {
    const response = await fetch(url, {
      method: request.method,
      redirect: "error",
      headers: request.headers,
      body: request.body,
      signal: AbortSignal.timeout(8000),
    });
    if (!response.ok)
      throw new CoordinatorError(request.failure(response.status), { status: response.status });
    const { code, token, host } = request.credentials(await response.json());
    const room = new Coordinator(options, code, token, host);
    try {
      await room.connect();
      return room;
    } catch (error) {
      room.close();
      throw error;
    }
  }
  private async loadIce(reportProgress = true) {
    if (reportProgress) this.options.onProgress?.("ice");
    if (this.options.iceServers !== undefined) {
      this.ice = this.options.iceServers;
      return;
    }
    const result = iceSchema.safeParse(await this.http(`/v1/rooms/${this.code}/ice`, "POST"));
    if (!result.success) throw new CoordinatorError("协调服务返回了无效的 ICE 配置");
    // 本阶段只使用 STUN，服务器 TURN 留待后续收费中继接入。
    this.ice = result.data.iceServers
      .flatMap((entry) => (typeof entry.urls === "string" ? [entry.urls] : entry.urls))
      .filter((url) => /^stun:[^\s]+$/.test(url));
    if (!this.ice.length)
      this.ice = ["stun:stun.miwifi.com:3478", "stun:stun.chat.bilibili.com:3478"];
  }
  private clearSocketTimers() {
    if (this.heartbeat !== undefined) clearInterval(this.heartbeat);
    this.heartbeat = undefined;
    if (this.pingTimer !== undefined) clearInterval(this.pingTimer);
    this.pingTimer = undefined;
    if (this.pongTimer !== undefined) clearTimeout(this.pongTimer);
    this.pongTimer = undefined;
  }
  private resetReconnect() {
    this.reconnectInFlight = false;
    this.reconnectDeadline = undefined;
    this.reconnectAttempt = 0;
  }
  private startLiveness(socket: WebSocket) {
    this.clearSocketTimers();
    this.lastPongAt = Date.now();
    if (this.host) {
      this.heartbeat = setInterval(() => {
        if (!this.stopped && this.socket === socket && socket.readyState === WebSocket.OPEN)
          socket.send(JSON.stringify({ type: "heartbeat" }));
      }, this.timing.heartbeatMs);
    }
    this.pingTimer = setInterval(() => {
      if (this.stopped || this.socket !== socket || socket.readyState !== WebSocket.OPEN) return;
      const sentAt = Date.now();
      socket.send("ping");
      if (this.pongTimer === undefined) {
        this.pongTimer = setTimeout(() => {
          this.pongTimer = undefined;
          if (this.stopped || this.socket !== socket) return;
          if (this.lastPongAt < sentAt) socket.close();
        }, this.timing.pongTimeoutMs);
      }
    }, this.timing.pingIntervalMs);
  }
  private scheduleReconnect() {
    if (this.stopped || !this.host || !this.connectedOnce || this.terminalDisconnect) return false;
    if (this.reconnectTimer !== undefined) return true;
    const now = Date.now();
    this.reconnectDeadline ??= now + this.timing.reconnectWindowMs;
    const remaining = this.reconnectDeadline - now;
    const backoffs = this.timing.reconnectBackoffMs;
    const delay = backoffs[Math.min(this.reconnectAttempt, backoffs.length - 1)] ?? 15_000;
    if (remaining <= 0 || delay > remaining) {
      this.reconnectDeadline = undefined;
      this.reconnectAttempt = 0;
      return false;
    }
    this.reconnectAttempt++;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined;
      if (this.stopped || this.terminalDisconnect) {
        this.emitStateChange();
        return;
      }
      this.reconnectInFlight = true;
      void this.connect(true).catch(() => {
        if (this.reconnectInFlight) {
          this.reconnectInFlight = false;
          this.emitStateChange();
        }
      });
    }, delay);
    return true;
  }
  private connect(reconnect = false) {
    if (!reconnect) this.options.onProgress?.("coordinator");
    return new Promise<void>((resolve, reject) => {
      const Socket = WebSocket as unknown as new (
        url: string,
        options: Bun.WebSocketOptions,
      ) => WebSocket;
      const socket = new Socket(
        `${this.base.replace(/^http/, "ws")}/v1/rooms/${this.code}/socket`,
        { headers: { Authorization: `Bearer ${this.token}` } },
      );
      const session: Session = {
        socket,
        reconnect,
        settled: false,
        closed: false,
        resolve,
        reject,
      };
      this.socket = socket;
      session.timer = setTimeout(
        () => this.onConnectTimeout(session),
        this.timing.connectTimeoutMs,
      );
      socket.addEventListener("message", (event) => this.onSocketMessage(session, event));
      socket.addEventListener("error", (event) => {
        const status = rejectStatus(event);
        if (status !== undefined) session.handshakeStatus = status;
        this.onSocketClose(session);
      });
      socket.addEventListener("close", () => this.onSocketClose(session));
    });
  }
  private settle(session: Session, error?: Error) {
    if (session.settled) return;
    session.settled = true;
    clearTimeout(session.timer);
    if (error) session.reject(error);
    else session.resolve();
  }
  private current(session: Session) {
    return !this.stopped && this.socket === session.socket;
  }
  private onConnectTimeout(session: Session) {
    if (this.socket === session.socket) session.socket.close();
    if (!session.reconnect) {
      this.error = `协调连接超时（${this.base}）；请检查协调服务及 WebSocket 网络连通性`;
      this.settle(session, new OnlineError("COORDINATOR_TIMEOUT", this.error));
    }
    this.onSocketClose(session);
  }
  private onSocketClose(session: Session) {
    if (session.closed) return;
    session.closed = true;
    clearTimeout(session.timer);
    if (this.socket === session.socket) {
      this.clearSocketTimers();
      this.online = false;
    }
    if (this.stopped) {
      this.reconnectInFlight = false;
      this.emitStateChange();
      this.settle(session, Error("协调连接已关闭"));
      return;
    }
    if (this.socket !== session.socket) {
      this.settle(session, Error("协调连接已替换"));
      return;
    }
    const status = session.handshakeStatus;
    if (status === 401 || status === 404) {
      this.terminalDisconnect = true;
      this.resetReconnect();
      this.error = `协调房间已失效（${status}），现有直连仍可继续；新玩家需要重新开放房间`;
    } else if (this.host && this.connectedOnce && !this.terminalDisconnect) {
      const scheduled = this.scheduleReconnect();
      this.reconnectInFlight = false;
      this.error =
        this.error && this.error !== RECONNECTING_ERROR
          ? this.error
          : scheduled
            ? RECONNECTING_ERROR
            : DISCONNECTED_ERROR;
    } else {
      this.reconnectInFlight = false;
      this.error ??= status !== undefined ? `协调服务请求失败（${status}）` : DISCONNECTED_ERROR;
    }
    this.emitStateChange();
    this.settle(session, Error(this.error ?? "协调连接已关闭"));
    // 保留已建立的 P2P；握手中的连接由 NativePeer 超时清理。
  }
  private onSocketMessage(session: Session, event: MessageEvent) {
    if (!this.current(session)) return;
    if (event.data === "pong") {
      this.lastPongAt = Date.now();
      if (this.pongTimer !== undefined) {
        clearTimeout(this.pongTimer);
        this.pongTimer = undefined;
      }
      return;
    }
    // 消息按到达顺序串行处理，异步的 ICE 读取与审批不会让后续信令越过。
    this.tail = this.tail
      .then(() => {
        if (!this.current(session)) return;
        return this.dispatch(session, event.data);
      })
      .catch((error: unknown) => this.onSessionError(session, error));
  }
  private onSessionError(session: Session, error: unknown) {
    if (!this.current(session)) return;
    // 仅保留受控安全错误，不输出 SDP、凭证或原始校验文本。
    this.error =
      error instanceof CoordinatorError ? error.message : "连接协调失败，请重新开放或加入房间";
    if (error instanceof CoordinatorError && error.terminal) {
      this.online = false;
      this.clearSocketTimers();
      this.terminalDisconnect = true;
      this.resetReconnect();
      if (this.reconnectTimer !== undefined) {
        clearTimeout(this.reconnectTimer);
        this.reconnectTimer = undefined;
      }
      this.emitStateChange();
    }
    this.settle(session, Error(this.error));
    session.socket.close();
  }
  private async dispatch(session: Session, raw: unknown) {
    if (typeof raw !== "string" || Buffer.byteLength(raw) > 64 * 1024)
      throw new CoordinatorError("协调信令格式无效");
    let data: unknown;
    try {
      data = JSON.parse(raw);
    } catch {
      throw new CoordinatorError("协调信令格式无效");
    }
    const parsed = inboundSchema.safeParse(data);
    if (!parsed.success) return this.onInvalid(data);
    const message = parsed.data;
    switch (message.type) {
      case "welcome":
        return this.onWelcome(session, message);
      case "peer-joined":
        if (this.host) await this.accept(message.peerId, true);
        return;
      case "approved":
        if (this.host) return;
        if (!this.ice.length) await this.loadIce();
        if (!this.current(session)) return;
        return this.makePeer("host", session.socket);
      case "signal":
        return this.onSignal(message);
      case "room-closed":
        throw new CoordinatorError("房间协调已中断，请重新开放或加入房间", { terminal: true });
      case "rejected":
        throw new CoordinatorError("房间加入请求已被拒绝", { terminal: true });
      case "error":
        if (message.error === "PEER_OFFLINE") return;
        throw new CoordinatorError("房间协调已中断，请重新开放或加入房间", { terminal: true });
    }
  }
  /** 已知类型的字段不符时按类型处理；未知类型（如心跳回执）忽略。 */
  private onInvalid(data: unknown) {
    if (!data || typeof data !== "object" || !("type" in data)) return;
    if (data.type === "welcome")
      throw new CoordinatorError("协调服务协议不匹配，请更新协调服务后重试", { terminal: true });
    if (data.type === "peer-joined" && this.host) throw new CoordinatorError("协调玩家身份无效");
    if (data.type === "signal" && "from" in data && typeof data.from === "string")
      this.rejectSignal(data.from);
  }
  private async onWelcome(session: Session, welcome: Extract<Inbound, { type: "welcome" }>) {
    if ((welcome.peerId === "host") !== this.host)
      throw new CoordinatorError("协调身份不符", { terminal: true });
    if (this.host) {
      if (!this.ice.length) await this.loadIce(!session.reconnect);
      if (!this.current(session)) return;
      this.markOnline(session);
      this.resetReconnect();
      this.emitStateChange();
      for (const id of welcome.peers) await this.accept(id, welcome.pending?.includes(id) ?? false);
    } else {
      this.markOnline(session);
      this.reconnectInFlight = false;
      this.emitStateChange();
      if (welcome.approved) {
        if (!this.ice.length) await this.loadIce(!session.reconnect);
        if (!this.current(session)) return;
        await this.makePeer("host", session.socket);
      } else {
        this.options.onProgress?.("waiting");
      }
    }
    this.settle(session);
  }
  private markOnline(session: Session) {
    this.online = true;
    this.error = undefined;
    this.connectedOnce = true;
    this.startLiveness(session.socket);
  }
  private onSignal(message: Extract<Inbound, { type: "signal" }>) {
    const peer = this.peers.get(message.from);
    if (!peer) return;
    const parsed = signalDataSchema.safeParse(message.data);
    if (!parsed.success) return this.rejectSignal(message.from);
    const signal = parsed.data;
    try {
      if (signal.description) peer.receiveSignal({ kind: "description", ...signal.description });
      else
        peer.receiveSignal({
          kind: "candidate",
          candidate: signal.candidate.candidate,
          mid: signal.candidate.sdpMid ?? "0",
        });
    } catch {
      this.rejectSignal(message.from);
    }
  }
  private rejectSignal(from: string) {
    const peer = this.peers.get(from);
    if (!peer) return;
    peer.close(Error("对端信令无效"));
    this.peers.delete(from);
  }
  private async accept(id: string, pending: boolean) {
    if (!this.peers.has(id) && this.peers.size >= 16) {
      if (pending)
        await this.http(`/v1/rooms/${this.code}/decision`, "POST", { peerId: id, approve: false });
      return;
    }
    await this.makePeer(id, this.socket);
    // 这里只放行加密握手；游戏准入仍需房主在 P2P 内审批并验证身份。
    if (pending)
      await this.http(`/v1/rooms/${this.code}/decision`, "POST", { peerId: id, approve: true });
  }
  private async makePeer(id: string, expectedSocket?: WebSocket) {
    if (this.peers.has(id)) return;
    if (this.peers.size >= 16) throw new CoordinatorError("房间连接已满");
    const { NativePeer } = await import("./native-peer");
    if (this.stopped || (expectedSocket && this.socket !== expectedSocket) || this.peers.has(id))
      return;
    if (this.peers.size >= 16) throw new CoordinatorError("房间连接已满");
    const peer = new NativePeer({
      initiator: !this.host,
      iceServers: this.ice,
      onSignal: (signal: PeerSignal) => {
        if (this.socket?.readyState !== WebSocket.OPEN) throw Error("协调连接不可用");
        const data =
          signal.kind === "description"
            ? { description: { type: signal.type, sdp: signal.sdp } }
            : { candidate: { candidate: signal.candidate, sdpMid: signal.mid } };
        this.socket.send(JSON.stringify({ type: "signal", to: id, data }));
      },
    });
    this.options.onProgress?.("signaling");
    this.peers.set(id, peer);
    const release = () => {
      if (this.peers.get(id) === peer) this.peers.delete(id);
    };
    peer.addEventListener(
      "close",
      () => {
        release();
        if (this.host && !this.stopped && this.online)
          void this.http(`/v1/rooms/${this.code}/decision`, "POST", {
            peerId: id,
            approve: false,
          }).catch(() => undefined);
      },
      { once: true },
    );
    void peer.ready.then(
      (port) => port.addEventListener("close", release, { once: true }),
      release,
    );
    this.options.onPeer(peer);
  }
  close() {
    if (this.stopped) return;
    this.stopped = true;
    this.online = false;
    this.reconnectInFlight = false;
    this.clearSocketTimers();
    if (this.reconnectTimer !== undefined) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = undefined;
    this.reconnectDeadline = undefined;
    this.emitStateChange();
    this.socket?.close();
    for (const peer of this.peers.values()) peer.close();
    this.peers.clear();
    if (this.host) void this.http(`/v1/rooms/${this.code}`, "DELETE").catch(() => undefined);
  }
}
