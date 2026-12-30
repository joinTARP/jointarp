import { z } from "zod";

import type { OnlineStage } from "../../shared/online-progress";
import type { NativePeer, PeerSignal } from "./native-peer";
import { OnlineError } from "./online-error";

const credentialSchema = z.object({
  code: z.string().regex(/^\d{6}$/),
  hostToken: z.string().regex(/^[a-f0-9]{64}$/),
});
const guestSchema = z.object({ guestToken: z.string().regex(/^[a-f0-9]{64}$/) });
const welcomeSchema = z.object({
  type: z.literal("welcome"),
  protocolVersion: z.literal(1),
  peerId: z.string(),
  peers: z.array(z.string()).max(16),
  pending: z.array(z.string()).max(16).optional(),
  approved: z.boolean(),
});
const iceSchema = z.object({
  iceServers: z.array(z.object({ urls: z.union([z.string(), z.array(z.string())]) })).max(16),
});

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
  reconnectWindowMs: 60_000,
  reconnectBackoffMs: [1_000, 2_000, 4_000, 8_000, 15_000],
  connectTimeoutMs: 10_000,
};

const RECONNECTING_ERROR = "协调连接已断开，正在尝试重连；现有直连仍可继续";
const DISCONNECTED_ERROR = "协调连接已断开，现有直连仍可继续；新玩家需要重新开放房间";

class CoordinatorError extends Error {
  readonly terminal: boolean;
  constructor(message: string, options?: { terminal?: boolean }) {
    super(message);
    this.name = "CoordinatorError";
    this.terminal = options?.terminal ?? false;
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
    readonly base: string,
    readonly code: string,
    private readonly token: string,
    private readonly host: boolean,
    private readonly onPeer: (peer: NativePeer) => void,
    private readonly iceOverride?: string[],
    private readonly onProgress?: (stage: OnlineStage) => void,
    timing?: CoordinatorTimingOptions,
    onStateChange?: () => void,
  ) {
    this.timing = { ...DEFAULT_TIMING, ...timing };
    this.onStateChange = onStateChange;
  }
  private async http(path: string, method: string, body?: unknown) {
    const response = await fetch(`${this.base}${path}`, {
      method,
      redirect: "error",
      headers: { Authorization: `Bearer ${this.token}`, "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(8000),
    });
    if (!response.ok) throw new CoordinatorError(`协调服务请求失败（${response.status}）`);
    return response.json();
  }
  static async create(
    base: string,
    onPeer: (peer: NativePeer) => void,
    ice?: string[],
    onProgress?: (stage: OnlineStage) => void,
    timing?: CoordinatorTimingOptions,
    onStateChange?: () => void,
  ) {
    base = coordinatorUrl(base);
    const response = await fetch(`${base}/v1/rooms`, {
      method: "POST",
      redirect: "error",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ protocolVersion: 1 }),
      signal: AbortSignal.timeout(8000),
    });
    if (!response.ok) throw Error(`无法开放互联网房间（${response.status}）`);
    const credentials = credentialSchema.parse(await response.json());
    const room = new Coordinator(
      base,
      credentials.code,
      credentials.hostToken,
      true,
      onPeer,
      ice,
      onProgress,
      timing,
      onStateChange,
    );
    try {
      await room.connect();
      return room;
    } catch (error) {
      room.close();
      throw error;
    }
  }
  static async join(
    base: string,
    code: string,
    onPeer: (peer: NativePeer) => void,
    ice?: string[],
    onProgress?: (stage: OnlineStage) => void,
    timing?: CoordinatorTimingOptions,
  ) {
    base = coordinatorUrl(base);
    if (!/^\d{6}$/.test(code)) throw Error("请输入六位房间码");
    const response = await fetch(`${base}/v1/rooms/${code}/join`, {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(8000),
    });
    if (!response.ok) throw Error(`无法加入，请检查房间码与房主网络（${response.status}）`);
    const credentials = guestSchema.parse(await response.json());
    const room = new Coordinator(
      base,
      code,
      credentials.guestToken,
      false,
      onPeer,
      ice,
      onProgress,
      timing,
    );
    try {
      await room.connect();
      return room;
    } catch (error) {
      room.close();
      throw error;
    }
  }
  private async loadIce(reportProgress = true) {
    if (reportProgress) this.onProgress?.("ice");
    if (this.iceOverride !== undefined) {
      this.ice = this.iceOverride;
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
    if (!reconnect) this.onProgress?.("coordinator");
    return new Promise<void>((resolve, reject) => {
      let settled = false;
      let handledClose = false;
      let handshakeStatus: number | undefined;
      const finishResolve = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve();
      };
      const finishReject = (error: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(error);
      };
      const Socket = WebSocket as unknown as new (
        url: string,
        options: Bun.WebSocketOptions,
      ) => WebSocket;
      const socket = new Socket(
        `${this.base.replace(/^http/, "ws")}/v1/rooms/${this.code}/socket`,
        { headers: { Authorization: `Bearer ${this.token}` } },
      );
      this.socket = socket;
      const handleClose = () => {
        if (handledClose) return;
        handledClose = true;
        clearTimeout(timer);
        if (this.socket === socket) {
          this.clearSocketTimers();
          this.online = false;
        }
        if (this.stopped) {
          this.reconnectInFlight = false;
          this.emitStateChange();
          finishReject(Error("协调连接已关闭"));
          return;
        }
        if (this.socket !== socket) {
          finishReject(Error("协调连接已替换"));
          return;
        }
        if (handshakeStatus === 401 || handshakeStatus === 404) {
          this.terminalDisconnect = true;
          this.reconnectInFlight = false;
          this.reconnectDeadline = undefined;
          this.reconnectAttempt = 0;
          this.error = `协调房间已失效（${handshakeStatus}），现有直连仍可继续；新玩家需要重新开放房间`;
        } else if (this.host && this.connectedOnce && !this.terminalDisconnect) {
          if (this.scheduleReconnect()) {
            this.reconnectInFlight = false;
            this.error =
              this.error && this.error !== RECONNECTING_ERROR ? this.error : RECONNECTING_ERROR;
          } else {
            this.reconnectInFlight = false;
            this.error =
              this.error && this.error !== RECONNECTING_ERROR ? this.error : DISCONNECTED_ERROR;
          }
        } else {
          this.reconnectInFlight = false;
          if (!this.error) {
            this.error =
              handshakeStatus !== undefined
                ? `协调服务请求失败（${handshakeStatus}）`
                : DISCONNECTED_ERROR;
          }
        }
        this.emitStateChange();
        finishReject(Error(this.error ?? "协调连接已关闭"));
        // 保留已建立的 P2P；握手中的连接由 NativePeer 超时清理。
      };
      const timer = setTimeout(() => {
        if (this.socket === socket) socket.close();
        if (!reconnect) {
          this.error = `协调连接超时（${this.base}）；请检查协调服务及 WebSocket 网络连通性`;
          finishReject(new OnlineError("COORDINATOR_TIMEOUT", this.error));
        }
        handleClose();
      }, this.timing.connectTimeoutMs);
      socket.addEventListener("message", (event) => {
        if (this.stopped || this.socket !== socket) return;
        if (event.data === "pong") {
          this.lastPongAt = Date.now();
          if (this.pongTimer !== undefined) {
            clearTimeout(this.pongTimer);
            this.pongTimer = undefined;
          }
          return;
        }
        this.tail = this.tail
          .then(async () => {
            if (this.stopped || this.socket !== socket) return;
            if (typeof event.data !== "string" || Buffer.byteLength(event.data) > 64 * 1024)
              throw new CoordinatorError("协调信令格式无效");
            let data: Record<string, unknown>;
            try {
              data = JSON.parse(event.data) as Record<string, unknown>;
            } catch {
              throw new CoordinatorError("协调信令格式无效");
            }
            if (data.type === "welcome") {
              const parsed = welcomeSchema.safeParse(data);
              if (!parsed.success)
                throw new CoordinatorError("协调服务协议不匹配，请更新协调服务后重试", {
                  terminal: true,
                });
              const welcome = parsed.data;
              if ((welcome.peerId === "host") !== this.host)
                throw new CoordinatorError("协调身份不符", { terminal: true });
              if (this.host) {
                if (!this.ice.length) await this.loadIce(!reconnect);
                if (this.stopped || this.socket !== socket) return;
                this.online = true;
                this.error = undefined;
                this.connectedOnce = true;
                this.reconnectInFlight = false;
                this.reconnectDeadline = undefined;
                this.reconnectAttempt = 0;
                this.emitStateChange();
                this.startLiveness(socket);
                for (const id of welcome.peers)
                  await this.accept(id, welcome.pending?.includes(id) ?? false);
              } else {
                this.online = true;
                this.error = undefined;
                this.connectedOnce = true;
                this.reconnectInFlight = false;
                this.emitStateChange();
                this.startLiveness(socket);
                if (welcome.approved) {
                  if (!this.ice.length) await this.loadIce(!reconnect);
                  if (this.stopped || this.socket !== socket) return;
                  await this.makePeer("host", socket);
                } else {
                  this.onProgress?.("waiting");
                }
              }
              finishResolve();
            } else if (data.type === "peer-joined" && this.host) {
              if (typeof data.peerId !== "string" || !/^[a-f0-9-]{36}$/.test(data.peerId))
                throw new CoordinatorError("协调玩家身份无效");
              await this.accept(data.peerId, true);
            } else if (data.type === "approved" && !this.host) {
              if (!this.ice.length) await this.loadIce();
              if (this.stopped || this.socket !== socket) return;
              await this.makePeer("host", socket);
            } else if (data.type === "signal") {
              const from = typeof data.from === "string" ? data.from : undefined;
              const peer = from ? this.peers.get(from) : undefined;
              if (!peer || !from) return;
              try {
                const signal = data.data as
                  | {
                      description?: { type: "offer" | "answer"; sdp: string };
                      candidate?: { candidate: string; sdpMid?: string };
                    }
                  | undefined;
                if (signal?.description && !signal.candidate)
                  peer.receiveSignal({ kind: "description", ...signal.description });
                else if (signal?.candidate && !signal.description)
                  peer.receiveSignal({
                    kind: "candidate",
                    candidate: signal.candidate.candidate,
                    mid: signal.candidate.sdpMid ?? "0",
                  });
                else throw Error("无效协商消息");
              } catch {
                peer.close(Error("对端信令无效"));
                this.peers.delete(from);
              }
            } else if (data.type === "room-closed") {
              throw new CoordinatorError("房间协调已中断，请重新开放或加入房间", {
                terminal: true,
              });
            } else if (data.type === "rejected") {
              throw new CoordinatorError("房间加入请求已被拒绝", { terminal: true });
            } else if (data.type === "error") {
              if (data.error === "PEER_OFFLINE") return;
              throw new CoordinatorError("房间协调已中断，请重新开放或加入房间", {
                terminal: true,
              });
            }
          })
          .catch((error: unknown) => {
            if (this.stopped || this.socket !== socket) return;
            // 仅保留受控安全错误，不输出 SDP、凭证或原始校验文本。
            this.error =
              error instanceof CoordinatorError
                ? error.message
                : "连接协调失败，请重新开放或加入房间";
            if (error instanceof CoordinatorError && error.terminal) {
              this.online = false;
              this.clearSocketTimers();
              this.terminalDisconnect = true;
              this.reconnectInFlight = false;
              this.reconnectDeadline = undefined;
              this.reconnectAttempt = 0;
              if (this.reconnectTimer !== undefined) {
                clearTimeout(this.reconnectTimer);
                this.reconnectTimer = undefined;
              }
              this.emitStateChange();
            }
            finishReject(Error(this.error));
            socket.close();
          });
      });
      socket.addEventListener("error", (event) => {
        const status = rejectStatus(event);
        if (status !== undefined) handshakeStatus = status;
        handleClose();
      });
      socket.addEventListener("close", handleClose);
    });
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
    this.onProgress?.("signaling");
    this.peers.set(id, peer);
    peer.addEventListener(
      "close",
      () => {
        if (this.peers.get(id) === peer) this.peers.delete(id);
        if (this.host && !this.stopped && this.online)
          void this.http(`/v1/rooms/${this.code}/decision`, "POST", {
            peerId: id,
            approve: false,
          }).catch(() => undefined);
      },
      { once: true },
    );
    void peer.ready.then(
      (port) => {
        port.addEventListener(
          "close",
          () => {
            if (this.peers.get(id) === peer) this.peers.delete(id);
          },
          { once: true },
        );
      },
      () => {
        if (this.peers.get(id) === peer) this.peers.delete(id);
      },
    );
    this.onPeer(peer);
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
