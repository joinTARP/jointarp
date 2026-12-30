import type { OnlineProgress, OnlineStage } from "../../shared/online-progress";
import { Coordinator, CoordinatorError } from "./coordinator";
import { type NativePeer } from "./native-peer";
import { OnlineError } from "./online-error";
import type { GuestTransport, RoomGuest } from "./room-guest";
import type { RoomHost } from "./room-host";

/** 互联网开房所需的房主槽位；由门面保证内网与互联网互斥。 */
export type HostSlot = {
  prepare(roomId: string): Promise<RoomHost>;
  abandon(host: RoomHost): void;
  notify(roomId: string): void;
};

/** 互联网建连：通过协调服务交换信令，产出的连接交给 RoomHost 或 RoomGuest。 */
export class OnlineRooms {
  private hosted?: { roomId: string; coordinator: Coordinator };
  private hostGeneration = 0;
  private hostingRoomId?: string;
  private attempt?: { target: string; progress: OnlineProgress; peer?: NativePeer };
  private readonly base: string;
  private readonly ice?: string[];
  constructor(
    private readonly hosts: HostSlot,
    private readonly guest: RoomGuest,
    options?: { coordinatorUrl?: string; iceServers?: string[] },
    /** 当前尝试的阶段或连接指标变化；推送方负责合并频率。 */
    private readonly onProgress: () => void = () => {},
  ) {
    this.base =
      options?.coordinatorUrl ??
      process.env.TARP_COORDINATOR_URL ??
      "https://online.jointarp.party";
    this.ice = options?.iceServers;
  }
  progress(target: string): OnlineProgress | null {
    const attempt = this.attempt;
    if (!attempt || attempt.target !== target) return null;
    if (attempt.peer && ["signaling", "connecting", "channels"].includes(attempt.progress.stage))
      return { ...attempt.progress, ...attempt.peer.progress() };
    return attempt.progress;
  }
  private begin(target: string) {
    const attempt = {
      target,
      progress: { stage: "service", startedAt: Date.now() } as OnlineProgress,
      peer: undefined as NativePeer | undefined,
    };
    this.attempt = attempt;
    this.onProgress();
    return {
      attempt,
      update: (stage: OnlineStage) => {
        attempt.progress.stage = stage;
        if (this.attempt === attempt) this.onProgress();
      },
    };
  }
  status(roomId: string) {
    const host = this.hosted?.roomId === roomId ? this.hosted.coordinator : undefined;
    return host
      ? {
          code: host.online || host.reconnecting ? host.code : null,
          connected: host.online,
          reconnecting: host.reconnecting,
          error: host.error ?? null,
        }
      : null;
  }
  async host(roomId: string) {
    if (this.hosted) {
      if (this.hosted.roomId !== roomId) throw Error("请先停止另一个互联网房间");
      return;
    }
    if (this.hostingRoomId) {
      if (this.hostingRoomId !== roomId) throw Error("请先停止另一个房间的联机");
      throw Error("正在开放互联网房间");
    }
    const generation = this.hostGeneration;
    this.hostingRoomId = roomId;
    const { update } = this.begin(roomId);
    try {
      const host = await this.hosts.prepare(roomId);
      if (generation !== this.hostGeneration) {
        this.hosts.abandon(host);
        throw Error("开放房间已取消");
      }
      let coordinator: Coordinator;
      try {
        coordinator = await Coordinator.create({
          base: this.base,
          onPeer: (peer) => host.attach(peer),
          iceServers: this.ice,
          onProgress: update,
        });
      } catch (error) {
        this.hosts.abandon(host);
        throw error;
      }
      if (generation !== this.hostGeneration || this.hosted) {
        const cancelled = generation !== this.hostGeneration;
        coordinator.close();
        this.hosts.abandon(host);
        throw Error(cancelled ? "开放房间已取消" : "互联网房间已经开放");
      }
      coordinator.onStateChange = () => this.hosts.notify(roomId);
      update("connected");
      this.hosted = { roomId, coordinator };
      this.hosts.notify(roomId);
    } finally {
      if (this.hostingRoomId === roomId) this.hostingRoomId = undefined;
    }
  }
  /** 建立到房主的加密连接；协调服务只负责信令，等待超过 30 秒给出协商超时。 */
  private open(code: string, signal: AbortSignal): Promise<GuestTransport> {
    const { attempt, update } = this.begin(code);
    return (async () => {
      const native = Promise.withResolvers<NativePeer>();
      const coordinator = await Coordinator.join({
        base: this.base,
        code,
        onPeer: native.resolve,
        iceServers: this.ice,
        onProgress: update,
      });
      let timeout: ReturnType<typeof setTimeout> | undefined;
      const abort = () => native.reject(signal.reason ?? Error("加入房间已取消"));
      signal.addEventListener("abort", abort, { once: true });
      try {
        signal.throwIfAborted();
        timeout = setTimeout(() => {
          const detail = `等待房主协商超时；协调服务=${coordinator.online ? "已连接" : "已断开"}${coordinator.error ? `；${coordinator.error}` : ""}。请确认房主仍在线并重新开放房间`;
          native.reject(new OnlineError("HOST_NEGOTIATION_TIMEOUT", detail));
        }, 30_000);
        const peer = await native.promise;
        attempt.peer = peer;
        peer.addEventListener("progress", () => {
          if (this.attempt === attempt) this.onProgress();
        });
        if (this.attempt === attempt) this.onProgress();
        return { peer, close: () => coordinator.close() };
      } catch (error) {
        coordinator.close();
        throw error;
      } finally {
        clearTimeout(timeout);
        signal.removeEventListener("abort", abort);
      }
    })();
  }
  async join(code: string, signal?: AbortSignal, expectedRoomId?: string, awaitDecision = false) {
    if (!/^\d{6}$/.test(code)) throw Error("请输入六位房间码");
    const reply = await this.guest.join(code, (abort) => this.open(code, abort), {
      signal,
      expectedRoomId,
      awaitDecision,
      wrongRoom: "房间码属于另一个房间，请输入原房间的新房间码",
      // 房主重新开房会换码，旧房间码在协调服务失效后自动重连不再重试。
      terminal: (error) =>
        error instanceof CoordinatorError &&
        error.status !== undefined &&
        [401, 403, 404, 410].includes(error.status),
      onStage: (stage) => {
        if (this.attempt?.target !== code) return;
        this.attempt.progress.stage = stage;
        this.onProgress();
      },
    });
    if (reply.status === "rejected" && this.attempt?.target === code) {
      this.attempt = undefined;
      this.onProgress();
    }
    return reply;
  }
  cancelJoin(code?: string) {
    this.guest.cancelJoin(code);
    if (
      this.attempt &&
      (code ? this.attempt.target === code : this.attempt.target !== this.hostingRoomId)
    ) {
      this.attempt = undefined;
      this.onProgress();
    }
  }
  /** 停止协调；已交给 RoomHost 的连接由其按断开原因关闭，这里不重复关闭。 */
  stop(roomId: string) {
    if (this.hosted?.roomId === roomId || this.hostingRoomId === roomId) this.hostGeneration++;
    if (this.hosted?.roomId === roomId) {
      const coordinator = this.hosted.coordinator;
      this.hosted = undefined;
      coordinator.onStateChange = undefined;
      coordinator.peers.clear();
      coordinator.close();
      this.hosts.notify(roomId);
    }
  }
  close() {
    this.hostGeneration++;
    if (this.hosted) this.stop(this.hosted.roomId);
    this.cancelJoin();
    this.attempt = undefined;
  }
}
