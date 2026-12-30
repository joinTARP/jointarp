import { createHash } from "node:crypto";

import { PeerConnection, type DataChannel } from "node-datachannel";

import { ChannelPort } from "./channel-port";
import { OnlineError } from "./online-error";
import { signalSchema, type PeerSignal } from "./peer-signal";

export type { PeerSignal };

/** 互联网资源通道默认限速；内网入口按局域网带宽单独传入。 */
export const DEFAULT_RESOURCE_RATE = 2 * 1024 * 1024;

/** 单个已授权玩家的可靠有序 RPC 连接；身份与房间准入由调用方验证。 */
export class NativePeer extends EventTarget {
  readonly ready: Promise<ChannelPort>;
  readonly resourcesReady: Promise<ChannelPort>;
  /** 本机候选收集完成；非逐条交换信令的入口据此一次性发送全部候选。 */
  readonly gathered: Promise<void>;
  private resolveGathered!: () => void;
  private readonly resourceRate: number;
  private resourcePort?: ChannelPort;
  private resolveResources!: (port: ChannelPort) => void;
  private rejectResources!: (error: Error) => void;
  get isClosed() {
    return this.closed;
  }
  private readonly peer: PeerConnection;
  private port?: ChannelPort;
  private closed = false;
  private described = false;
  private opened = 0;
  private state = "new";
  private iceState = "new";
  private gatheringState = "new";
  private localDescription = false;
  private localCandidates = 0;
  private remoteCandidates = 0;
  private candidates: Extract<PeerSignal, { kind: "candidate" }>[] = [];
  private resolve!: (port: ChannelPort) => void;
  private reject!: (error: Error) => void;
  private timer?: ReturnType<typeof setTimeout>;
  private disconnectTimer?: ReturnType<typeof setTimeout>;
  constructor(options: {
    initiator: boolean;
    iceServers: string[];
    onSignal: (signal: PeerSignal) => void;
    disconnectGraceMs?: number;
    resourceRate?: number;
    createPeer?: (iceServers: string[]) => PeerConnection;
  }) {
    super();
    this.resourceRate = options.resourceRate ?? DEFAULT_RESOURCE_RATE;
    this.gathered = new Promise((resolve) => {
      this.resolveGathered = resolve;
    });
    this.resourcesReady = new Promise((resolve, reject) => {
      this.resolveResources = resolve;
      this.rejectResources = reject;
    });
    void this.resourcesReady.catch(() => undefined);
    this.ready = new Promise((resolve, reject) => {
      this.resolve = resolve;
      this.reject = reject;
    });
    // 调用方可能在交换信令后才等待 ready。
    void this.ready.catch(() => undefined);
    this.peer =
      options.createPeer?.(options.iceServers) ??
      new PeerConnection("tarp-rpc", { iceServers: options.iceServers });
    const disconnectGraceMs = Math.max(0, options.disconnectGraceMs ?? 10_000);
    this.timer = setTimeout(
      () =>
        this.close(
          new OnlineError(
            "HANDSHAKE_TIMEOUT",
            `联机握手超时；${this.diagnostics()}。当前仅支持直连，可尝试切换网络后重试`,
          ),
        ),
      30_000,
    );
    const emit = (signal: PeerSignal) => {
      if (this.closed) return;
      try {
        options.onSignal(signal);
      } catch {
        this.close(Error("信令发送失败"));
      }
    };
    this.peer.onLocalDescription((sdp, type) => {
      if (type === "offer" || type === "answer") {
        this.localDescription = true;
        emit({ kind: "description", sdp, type });
      }
    });
    this.peer.onLocalCandidate((candidate, mid) => {
      this.localCandidates++;
      emit({ kind: "candidate", candidate, mid });
      this.changed();
    });
    this.peer.onIceStateChange((state) => {
      this.iceState = state;
      this.changed();
    });
    this.peer.onGatheringStateChange((state) => {
      this.gatheringState = state;
      if (state === "complete") this.resolveGathered();
    });
    this.peer.onStateChange((state) => {
      this.state = state;
      this.changed();
      if (state === "connected") {
        if (this.disconnectTimer !== undefined) {
          clearTimeout(this.disconnectTimer);
          this.disconnectTimer = undefined;
        }
        return;
      }
      if (state === "disconnected") {
        if (this.closed || this.disconnectTimer !== undefined) return;
        this.disconnectTimer = setTimeout(() => {
          this.disconnectTimer = undefined;
          if (!this.closed && this.state !== "connected")
            this.close(
              new OnlineError("PEER_DISCONNECTED", `对端连接已断开；${this.diagnostics()}`),
            );
        }, disconnectGraceMs);
        return;
      }
      if (state === "failed" || state === "closed")
        this.close(new OnlineError("PEER_DISCONNECTED", `对端连接已断开；${this.diagnostics()}`));
    });
    this.peer.onDataChannel((channel) => this.attach(channel));
    if (options.initiator) {
      this.attach(this.peer.createDataChannel("tarp-rpc-v1"));
      this.attach(this.peer.createDataChannel("tarp-resources-v1"));
    }
  }
  private attach(channel: DataChannel) {
    const resource = channel.getLabel() === "tarp-resources-v1";
    if (
      this.closed ||
      (resource ? this.resourcePort : this.port) ||
      !["tarp-rpc-v1", "tarp-resources-v1"].includes(channel.getLabel())
    ) {
      channel.close();
      return;
    }
    const port = new ChannelPort(channel, resource ? this.resourceRate : undefined);
    if (resource) this.resourcePort = port;
    else this.port = port;
    if (resource) {
      port.addEventListener("close", () => this.rejectResources(Error("资源通道已关闭")), {
        once: true,
      });
    } else {
      port.addEventListener("close", () => this.close(), { once: true });
    }
    let didOpen = false;
    const opened = () => {
      if (didOpen || this.closed) return;
      didOpen = true;
      if (++this.opened === 2) {
        clearTimeout(this.timer);
        this.timer = undefined;
      }
      this.changed();
      if (resource) this.resolveResources(port);
      else this.resolve(port);
    };
    channel.onOpen(opened);
    if (channel.isOpen()) opened();
  }
  receiveSignal(input: unknown) {
    if (this.closed) throw Error("联机连接已关闭");
    const signal = signalSchema.parse(input);
    if (signal.kind === "description") {
      if (this.described) throw Error("不接受重复握手");
      this.peer.setRemoteDescription(signal.sdp, signal.type);
      this.described = true;
      for (const entry of this.candidates) this.peer.addRemoteCandidate(entry.candidate, entry.mid);
      this.candidates = [];
    } else if (this.described) {
      this.remoteCandidates++;
      this.peer.addRemoteCandidate(signal.candidate, signal.mid);
    } else {
      if (this.candidates.length >= 128) throw Error("远端候选数量超限");
      this.remoteCandidates++;
      this.candidates.push(signal);
    }
    this.changed();
  }
  /** 进度指标（候选数、连接状态、通道开放）变化；监听方自行合并推送频率。 */
  private changed() {
    if (!this.closed) this.dispatchEvent(new Event("progress"));
  }
  /** 候选收集完成后的完整本机描述，SDP 已内含全部候选，用于一次性交换的信令入口。 */
  async gatheredDescription(): Promise<Extract<PeerSignal, { kind: "description" }>> {
    await this.gathered;
    if (this.closed) throw Error("联机连接已关闭");
    const description = this.peer.localDescription();
    if (!description || (description.type !== "offer" && description.type !== "answer"))
      throw Error("本机连接描述不可用");
    return { kind: "description", type: description.type, sdp: description.sdp };
  }
  identityBinding() {
    const identity = (sdp: string | undefined) => {
      const fingerprint = sdp?.match(/^a=fingerprint:([^\r\n]+)$/m)?.[1];
      const ice = sdp?.match(/^a=ice-ufrag:([^\r\n]+)$/m)?.[1];
      if (!fingerprint || !ice) throw Error("加密通道身份不可用");
      return [fingerprint, ice];
    };
    if (this.closed) throw Error("加密通道已关闭");
    const endpoints = [
      identity(this.peer.localDescription()?.sdp),
      identity(this.peer.remoteDescription()?.sdp),
    ].sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
    return createHash("sha256").update(JSON.stringify(endpoints)).digest("hex");
  }
  progress() {
    const stage = !this.described
      ? "signaling"
      : this.state === "connected"
        ? "channels"
        : "connecting";
    return {
      stage,
      detail: `已收集 ${this.localCandidates} 个本机候选，收到 ${this.remoteCandidates} 个对方候选；数据通道 ${this.opened}/2`,
    } as const;
  }
  diagnostics() {
    // 只记录状态和数量，不包含 SDP、候选 IP 或身份凭证。
    return `P2P=${this.state}，ICE=${this.iceState}，候选收集=${this.gatheringState}，描述发送/接收=${Number(this.localDescription)}/${Number(this.described)}，候选发送/接收=${this.localCandidates}/${this.remoteCandidates}，通道=${this.opened}/2`;
  }
  selectedCandidatePair() {
    return this.peer.getSelectedCandidatePair();
  }
  close(error = Error("联机连接已关闭")) {
    if (this.closed) return;
    this.closed = true;
    if (this.timer !== undefined) clearTimeout(this.timer);
    this.timer = undefined;
    if (this.disconnectTimer !== undefined) clearTimeout(this.disconnectTimer);
    this.disconnectTimer = undefined;
    this.candidates = [];
    this.reject(error);
    this.rejectResources(error);
    this.port?.close(error);
    this.resourcePort?.close(error);
    this.peer.close();
    this.dispatchEvent(new Event("close"));
    // 不在单个玩家离线时调用全局 cleanup，其他房间连接仍可能使用原生运行时。
  }
}
