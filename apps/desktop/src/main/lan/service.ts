import type { Router } from "@orpc/server";

import type {
  ModuleSyncProgress,
  DisconnectReason,
  OnlineProgress,
  ReconnectStatus,
} from "../../shared/online-progress";
import type { DesktopRpcContext } from "../desktop-rpc-context";
import { RoomGuest, type ReconnectTiming } from "../online/room-guest";
import { MAX_ROOM_CONNECTIONS, memberProofs, RoomHost } from "../online/room-host";
import { OnlineRooms } from "../online/rooms";
import { lanAddress, LanSignalServer, openLanPeer } from "./signal-server";

export type { Remote } from "../online/room-guest";

export type LanStatus = {
  remote: boolean;
  hosting: boolean;
  connection: "connected" | "reconnecting" | "disconnected" | "local";
  disconnectReason?: DisconnectReason | null;
  reconnect?: ReconnectStatus | null;
  syncProgress?: ModuleSyncProgress | null;
  online: {
    code: string | null;
    connected: boolean;
    reconnecting?: boolean;
    error: string | null;
  } | null;
  addresses: string[];
  pending: Array<{ id: string; nickname: string }>;
};

type Hosted = { room: RoomHost; kind: "lan" | "online"; server?: LanSignalServer };

/** 联机门面：组合房主（RoomHost）、内网信令、互联网协调与访客（RoomGuest），并维护状态订阅。 */
export class LanService {
  private hosted?: Hosted;
  private readonly listeners = new Map<string, Set<() => void>>();
  private readonly progressListeners = new Set<() => void>();
  /** 内网入房尝试的阶段；互联网尝试由 OnlineRooms 记录。 */
  private lanAttempt?: { target: string; progress: OnlineProgress };
  readonly guest: RoomGuest;
  readonly online: OnlineRooms;
  constructor(
    private readonly directory: string,
    private readonly context: () => Promise<DesktopRpcContext>,
    private readonly router: Router<DesktopRpcContext>,
    options?: { coordinatorUrl?: string; iceServers?: string[]; reconnect?: ReconnectTiming },
  ) {
    this.guest = new RoomGuest(
      directory,
      context,
      (roomId) => this.notify(roomId),
      options?.reconnect,
    );
    this.online = new OnlineRooms(
      {
        prepare: async (roomId) => (await this.prepareHost(roomId, "online")).room,
        abandon: (room) => this.abandonHost(room),
        notify: (roomId) => this.notify(roomId),
      },
      this.guest,
      options,
      () => this.notifyProgress(),
    );
  }
  subscribe(roomId: string, listener: () => void): () => void {
    let set = this.listeners.get(roomId);
    if (!set) {
      set = new Set();
      this.listeners.set(roomId, set);
    }
    set.add(listener);
    return () => {
      set.delete(listener);
      if (set.size === 0) this.listeners.delete(roomId);
    };
  }
  notify(roomId: string) {
    const set = this.listeners.get(roomId);
    if (!set) return;
    for (const listener of [...set]) listener();
  }
  /** 入房或开房进度的变化通知，`lan.watchProgress` 据此推送。 */
  subscribeProgress(listener: () => void): () => void {
    this.progressListeners.add(listener);
    return () => this.progressListeners.delete(listener);
  }
  private notifyProgress() {
    for (const listener of [...this.progressListeners]) listener();
  }
  progress(target: string): OnlineProgress | null {
    const online = this.online.progress(target);
    if (online) return online;
    return this.lanAttempt?.target === target ? { ...this.lanAttempt.progress } : null;
  }
  private hostedRoom(roomId: string) {
    return this.hosted?.room.roomId === roomId ? this.hosted : undefined;
  }
  nextPendingExpiry(roomId: string): number | null {
    return this.hostedRoom(roomId)?.room.nextPendingExpiry() ?? null;
  }
  status(roomId: string): LanStatus {
    const hosted = this.hostedRoom(roomId);
    hosted?.room.prune(false);
    const online = this.online.status(roomId);
    const remote = this.guest.remote(roomId);
    return {
      remote: Boolean(remote),
      hosting: Boolean(hosted?.server || online),
      connection: remote?.closed
        ? ("disconnected" as const)
        : remote?.reconnecting
          ? ("reconnecting" as const)
          : remote
            ? ("connected" as const)
            : ("local" as const),
      disconnectReason: remote?.closed ? (remote.disconnectReason ?? "network") : null,
      reconnect: (!remote?.closed && remote?.reconnecting) || null,
      syncProgress: this.guest.syncProgress(roomId),
      online,
      addresses: hosted?.server?.addresses() ?? [],
      pending: hosted?.room.pending() ?? [],
    };
  }
  async host(roomId: string) {
    await this.prepareHost(roomId, "lan");
    this.notify(roomId);
    return this.status(roomId);
  }
  async onlineHost(roomId: string) {
    await this.online.host(roomId);
    return this.status(roomId);
  }
  private async prepareHost(roomId: string, kind: Hosted["kind"]): Promise<Hosted> {
    if (this.guest.remote(roomId)) throw new Error("只有房主可以开放联机");
    const current = () => {
      const hosted = this.hosted;
      if (!hosted) return undefined;
      if (hosted.room.roomId !== roomId) throw new Error("请先停止另一个房间的联机");
      if (kind === "lan" && hosted.kind !== "lan")
        throw new Error("请先停止互联网联机，再开放内网房间");
      if (kind === "online" && hosted.kind !== "online")
        throw new Error("请先停止内网联机，再开放互联网房间");
      return hosted;
    };
    const existing = current();
    if (existing) return existing;
    const room = await RoomHost.open({
      roomId,
      context: await this.context(),
      directory: this.directory,
      router: this.router,
      onChange: () => this.notify(roomId),
    });
    try {
      const raced = current();
      if (raced) {
        room.stop(true);
        return raced;
      }
    } catch (error) {
      room.stop(true);
      throw error;
    }
    const hosted: Hosted = {
      room,
      kind,
      server:
        kind === "lan"
          ? new LanSignalServer(
              (peer) => room.attach(peer),
              () => room.connections,
              MAX_ROOM_CONNECTIONS,
            )
          : undefined,
    };
    this.hosted = hosted;
    return hosted;
  }
  private abandonHost(room: RoomHost) {
    if (this.hosted?.room !== room || this.online.status(room.roomId)) return;
    this.hosted = undefined;
    room.stop(true);
    this.notify(room.roomId);
  }
  async decide(roomId: string, id: string, approve: boolean) {
    const hosted = this.hostedRoom(roomId);
    if (!hosted) throw new Error("申请已失效");
    await hosted.room.decide(id, approve);
    return this.status(roomId);
  }
  recent() {
    return this.guest.recent();
  }
  forgetRecent(roomId: string) {
    return this.guest.forgetRecent(roomId);
  }
  async removeMember(roomId: string, playerId: string) {
    const context = await this.context();
    if (this.guest.remote(roomId) || playerId === context.player.id)
      throw new Error("不能移除此成员");
    await context.chat.removeMember(roomId, playerId);
    await memberProofs(context.sessionsRoot, roomId).update((saved) => {
      delete saved[playerId];
      return saved;
    });
    this.hostedRoom(roomId)?.room.kick(playerId);
    this.notify(roomId);
  }
  async join(
    address: string,
    signal?: AbortSignal,
    expectedRoomId?: string,
    awaitDecision = false,
  ) {
    const target = address.trim();
    lanAddress(target);
    if (this.lanAttempt?.target !== target) {
      this.lanAttempt = { target, progress: { stage: "signaling", startedAt: Date.now() } };
      this.notifyProgress();
    }
    const attempt = this.lanAttempt;
    try {
      return await this.guest.join(target, (abort) => openLanPeer(target, abort), {
        signal,
        expectedRoomId,
        wrongRoom: "连接信息属于另一个房间，请输入原房间的新地址",
        awaitDecision,
        onStage: (stage) => {
          if (this.lanAttempt !== attempt) return;
          attempt.progress = { ...attempt.progress, stage };
          this.notifyProgress();
        },
      });
    } catch (error) {
      if (this.lanAttempt === attempt && !signal?.aborted) this.clearLanAttempt();
      throw error;
    }
  }
  private clearLanAttempt(target?: string) {
    if (!this.lanAttempt || (target && this.lanAttempt.target !== target)) return;
    this.lanAttempt = undefined;
    this.notifyProgress();
  }
  cancelJoin(address: string) {
    this.guest.cancelJoin(address.trim());
    this.clearLanAttempt(address.trim());
  }
  retryReconnect(roomId: string) {
    this.guest.retryReconnect(roomId);
    return this.status(roomId);
  }
  cancelReconnect(roomId: string) {
    this.guest.cancelReconnect(roomId);
    return this.status(roomId);
  }
  remote(roomId: string) {
    return this.guest.remote(roomId);
  }
  moduleResources(roomId: string, signal?: AbortSignal) {
    return this.guest.moduleResources(roomId, signal);
  }
  media(source: string, method: string) {
    return this.guest.media(source, method);
  }
  stop(roomId: string) {
    const hosted = this.hostedRoom(roomId);
    if (hosted) {
      this.hosted = undefined;
      hosted.server?.stop();
      hosted.room.stop();
    }
    this.online.stop(roomId);
    this.guest.leave(roomId);
    if (hosted) this.notify(roomId);
  }
  close() {
    // 关闭窗口或退出时同样先通知访客房主已停止，连接在短暂延迟后释放。
    if (this.hosted) this.stop(this.hosted.room.roomId);
    this.online.close();
    this.guest.close();
  }
}
