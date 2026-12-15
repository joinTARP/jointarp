import { existsSync } from "node:fs";
import { join } from "node:path";

import { createORPCClient } from "@orpc/client";
import { RPCLink } from "@orpc/client/message-port";
import { os, ORPCError, type Router, type RouterClient } from "@orpc/server";
import { RPCHandler } from "@orpc/server/message-port";

import type {
  DisconnectReason,
  OnlineDiagnosticData,
  OnlineProgress,
  OnlineStage,
} from "../../shared/online-progress";
import type { DesktopRpcContext } from "../desktop-rpc-context";
import {
  assertLanAccess,
  type Hosted,
  type LanService,
  type Member,
  type PeerOwner,
  type Remote,
} from "../lan/service";
import { Coordinator } from "./coordinator";
import { challengeSchema, createChallenge, proofSchema, verifyProof } from "./identity";
import { type NativePeer } from "./native-peer";
import { fetchResource, resourceRouter } from "./resources";

const credentials = proofSchema;
const procedure = os.$context<DesktopRpcContext>();

function diagnosticError(message: string, diagnostic: OnlineDiagnosticData) {
  return Object.assign(new Error(message), { diagnostic });
}

export function attachHost(
  host: Hosted,
  peer: NativePeer,
  router: Router<DesktopRpcContext>,
  options?: {
    onStateChange?: () => void;
    onGracefulClose?: (peer: NativePeer, timer: ReturnType<typeof setTimeout>) => void;
  },
) {
  let member: Member | undefined;
  let identity: string | undefined;
  const context = { ...host.context, player: { id: "", nickname: "" }, isHost: false };
  const challenge = createChallenge(host.roomId);
  let authenticated = false;
  let closing = false;
  let disconnectReason: DisconnectReason | undefined;
  const disconnect = Promise.withResolvers<DisconnectReason>();
  let deadline: ReturnType<typeof setTimeout> | undefined;
  const expire = () => peer.close(Error("玩家认证或审批超时"));
  const bind = () => {
    if (!member) throw new ORPCError("FORBIDDEN");
    context.player = member.player;
    authenticated = true;
    clearTimeout(deadline);
  };
  const owner: PeerOwner = {
    close: (reason) => {
      if (closing) return;
      closing = true;
      clearTimeout(deadline);
      resources.close();
      if (member && host.peerOwners.get(member.token) === owner) {
        host.peerOwners.delete(member.token);
      }
      if (!reason || peer.isClosed) {
        peer.close();
        return;
      }
      disconnectReason = reason;
      disconnect.resolve(reason);
      const timer = setTimeout(() => peer.close(), 150);
      timer.unref?.();
      peer.addEventListener("close", () => clearTimeout(timer), { once: true });
      options?.onGracefulClose?.(peer, timer);
    },
  };
  const authorize = () => {
    if (
      !authenticated ||
      !member ||
      host.peerOwners.get(member.token) !== owner ||
      host.members.get(member.token) !== member ||
      member.status !== "approved"
    )
      throw new ORPCError("FORBIDDEN", { message: "尚未获得房主授权" });
    return member.token;
  };
  const resources = resourceRouter((request) => host.request(request), authorize);
  const connection = {
    challenge: procedure.handler(() => challenge),
    join: procedure.input(credentials).handler(async ({ input }) => {
      let proof: string;
      try {
        proof = verifyProof(input, challenge, peer.identityBinding());
      } catch {
        throw new ORPCError("FORBIDDEN", { message: "玩家身份签名无效" });
      }
      const identityKey = `${input.player.id}:${proof}`;
      if (identity && identity !== identityKey)
        throw new ORPCError("FORBIDDEN", { message: "连接身份不可更改" });
      const first = !identity;
      identity = identityKey;
      const reply = await host.admit(input.player, proof);
      if (peer.isClosed) throw new ORPCError("PRECONDITION_FAILED");
      member = host.members.get(reply.token);
      if (!member) throw new ORPCError("FORBIDDEN");
      const previous = host.peerOwners.get(member.token);
      host.peerOwners.set(member.token, owner);
      if (previous && previous !== owner) previous.close();
      member.onDecision = (approve) => {
        if (host.peerOwners.get(member!.token) !== owner) return;
        if (approve) bind();
        else {
          clearTimeout(deadline);
          deadline = setTimeout(() => peer.close(), 5000);
        }
      };
      if (first) {
        clearTimeout(deadline);
        deadline = setTimeout(expire, Math.max(0, member.expires - Date.now()));
      }
      if (reply.status === "approved") bind();
      return reply;
    }),
    waitDisconnect: procedure.handler(async ({ signal }) => {
      if (disconnectReason) return disconnectReason;
      return await new Promise<DisconnectReason>((resolve, reject) => {
        const abort = () => reject(signal?.reason ?? Error("已取消"));
        if (signal?.aborted) {
          abort();
          return;
        }
        signal?.addEventListener("abort", abort, { once: true });
        void disconnect.promise.then((reason) => {
          signal?.removeEventListener("abort", abort);
          resolve(reason);
        });
      });
    }),
  };
  const handler = new RPCHandler(
    { ...router, connection },
    {
      clientInterceptors: [
        ({ path, input, next }) => {
          const name = path.join(".");
          if (name === "connection.waitDisconnect") {
            if (!authenticated) authorize();
            return next();
          }
          if (!["connection.join", "connection.challenge"].includes(name)) {
            authorize();
            if (path[0] !== "connection") assertLanAccess(path, input, host.roomId);
          }
          return next();
        },
      ],
    },
  );
  void peer.ready.then(
    (port) => {
      deadline = setTimeout(expire, 15_000);
      port.addEventListener(
        "close",
        () => {
          clearTimeout(deadline);
          resources.close();
          if (member && host.peerOwners.get(member.token) === owner) {
            host.peerOwners.delete(member.token);
            if (host.members.delete(member.token)) options?.onStateChange?.();
          }
        },
        { once: true },
      );
      handler.upgrade(port, { context });
    },
    () => resources.close(),
  );
  void peer.resourcesReady.then(
    (port) => {
      new RPCHandler(
        { resources: resources.router },
        {
          clientInterceptors: [
            ({ next }) => {
              authorize();
              return next();
            },
          ],
        },
      ).upgrade(port);
    },
    () => resources.close(),
  );
  return { connection, resources: resources.router };
}
type PeerClient = RouterClient<ReturnType<typeof attachHost>>;
type ConnectionClient = PeerClient["connection"];
type Guest = {
  code: string;
  coordinator: Coordinator;
  peer: NativePeer;
  link: RPCLink<object>;
  client: ConnectionClient;
  resources: PeerClient["resources"];
  approved: boolean;
  roomId?: string;
  disconnectReason?: DisconnectReason;
  timer: ReturnType<typeof setTimeout>;
};

export class OnlineRooms {
  private hosted?: { roomId: string; coordinator: Coordinator };
  private guest?: Guest;
  private joining?: { code: string; promise: Promise<Guest>; cancel: () => void };
  private hostGeneration = 0;
  private joinGeneration = 0;
  private hostingRoomId?: string;
  private attempt?: { target: string; progress: OnlineProgress; peer?: NativePeer };
  private readonly gracefullyClosing = new Map<NativePeer, ReturnType<typeof setTimeout>>();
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
    return {
      attempt,
      update: (stage: OnlineStage) => {
        attempt.progress.stage = stage;
      },
    };
  }
  private trackGracefulClose(peer: NativePeer, timer: ReturnType<typeof setTimeout>) {
    this.gracefullyClosing.set(peer, timer);
    peer.addEventListener(
      "close",
      () => {
        clearTimeout(timer);
        this.gracefullyClosing.delete(peer);
      },
      { once: true },
    );
  }
  private watchCoordinator(roomId: string, coordinator: Coordinator) {
    let online = coordinator.online;
    let error = coordinator.error;
    Object.defineProperty(coordinator, "online", {
      configurable: true,
      enumerable: true,
      get: () => online,
      set: (value: boolean) => {
        if (online === value) return;
        online = value;
        this.rooms.notify(roomId);
      },
    });
    Object.defineProperty(coordinator, "error", {
      configurable: true,
      enumerable: true,
      get: () => error,
      set: (value: string | undefined) => {
        if (error === value) return;
        error = value;
        this.rooms.notify(roomId);
      },
    });
  }
  private readonly base: string;
  private readonly ice?: string[];
  constructor(
    private readonly rooms: LanService,
    private readonly router: Router<DesktopRpcContext>,
    options?: { coordinatorUrl: string; iceServers?: string[] },
  ) {
    this.base =
      options?.coordinatorUrl ??
      process.env.TARP_COORDINATOR_URL ??
      "https://online.jointarp.party";
    this.ice = options?.iceServers;
  }
  status(roomId: string) {
    const host = this.hosted?.roomId === roomId ? this.hosted.coordinator : undefined;
    return host
      ? { code: host.online ? host.code : null, connected: host.online, error: host.error ?? null }
      : null;
  }
  async host(roomId: string) {
    if (this.hosted) {
      if (this.hosted.roomId !== roomId) throw Error("请先停止另一个互联网房间");
      return this.rooms.status(roomId);
    }
    const generation = this.hostGeneration;
    this.hostingRoomId = roomId;
    const { update } = this.begin(roomId);
    try {
      const host = await this.rooms.prepareHost(roomId, false);
      if (generation !== this.hostGeneration) {
        this.rooms.abandonHost(host);
        throw Error("开放房间已取消");
      }
      let coordinator: Coordinator;
      try {
        coordinator = await Coordinator.create(
          this.base,
          (peer) =>
            attachHost(host, peer, this.router, {
              onStateChange: () => this.rooms.notify(host.roomId),
              onGracefulClose: (closingPeer, timer) => this.trackGracefulClose(closingPeer, timer),
            }),
          this.ice,
          update,
        );
      } catch (error) {
        this.rooms.abandonHost(host);
        throw error;
      }
      if (generation !== this.hostGeneration) {
        coordinator.close();
        this.rooms.abandonHost(host);
        throw Error("开放房间已取消");
      }
      if (this.hosted) {
        coordinator.close();
        this.rooms.abandonHost(host);
        throw Error("互联网房间已经开放");
      }
      this.watchCoordinator(roomId, coordinator);
      update("connected");
      this.hosted = { roomId, coordinator };
      this.rooms.notify(roomId);
      return this.rooms.status(roomId);
    } finally {
      if (this.hostingRoomId === roomId) this.hostingRoomId = undefined;
    }
  }
  private async connect(code: string): Promise<Guest> {
    if (this.guest?.peer.isClosed) {
      clearTimeout(this.guest.timer);
      this.guest.coordinator.close();
      this.guest = undefined;
    }
    if (this.guest?.code === code) return this.guest;
    if (this.guest?.approved) throw Error("请先离开当前互联网房间");
    if (this.joining?.code === code) return this.joining.promise;
    this.cancelJoin();
    const generation = this.joinGeneration;
    const { attempt, update } = this.begin(code);
    let cancel = () => {};
    const promise = (async () => {
      let resolve!: (peer: NativePeer) => void;
      const native = new Promise<NativePeer>((ready) => {
        resolve = ready;
      });
      const coordinator = await Coordinator.join(this.base, code, resolve, this.ice, update);
      if (generation !== this.joinGeneration) {
        coordinator.close();
        throw Error("加入房间已取消");
      }
      let timeout!: ReturnType<typeof setTimeout>;
      const timedOut = new Promise<never>((_, reject) => {
        cancel = () => {
          coordinator.close();
          reject(Error("加入房间已取消"));
        };
        timeout = setTimeout(() => {
          const detail = `等待房主协商超时；协调服务=${coordinator.online ? "已连接" : "已断开"}${coordinator.error ? `；${coordinator.error}` : ""}。请确认房主仍在线并重新开放房间`;
          reject(diagnosticError(detail, { code: "HOST_NEGOTIATION_TIMEOUT", detail }));
        }, 30_000);
      });
      try {
        const peer = await Promise.race([native, timedOut]);
        attempt.peer = peer;
        const [port, resourcePort] = await Promise.all([peer.ready, peer.resourcesReady]);
        if (generation !== this.joinGeneration) throw Error("加入房间已取消");
        const link = new RPCLink({ port });
        const client = createORPCClient<PeerClient>(link).connection;
        const resources = createORPCClient<PeerClient>(
          new RPCLink({ port: resourcePort }),
        ).resources;
        const guest: Guest = {
          code,
          coordinator,
          peer,
          link,
          client,
          resources,
          approved: false,
          timer: setTimeout(() => {
            if (!guest.approved) this.cancelJoin(code);
          }, 120_000),
        };
        this.guest = guest;
        peer.addEventListener(
          "close",
          () => {
            clearTimeout(guest.timer);
            guest.coordinator.close();
            if (guest.roomId) {
              const remote = this.rooms.remote(guest.roomId);
              if (remote?.link === guest.link)
                this.rooms.markDisconnected(
                  guest.roomId,
                  remote,
                  guest.disconnectReason ?? "network",
                );
            }
            if (this.guest === guest) this.guest = undefined;
          },
          { once: true },
        );
        return guest;
      } catch (error) {
        coordinator.close();
        throw error;
      } finally {
        clearTimeout(timeout);
      }
    })();
    this.joining = { code, promise, cancel: () => cancel() };
    try {
      return await promise;
    } finally {
      if (this.joining?.promise === promise) this.joining = undefined;
    }
  }
  async join(code: string, signal?: AbortSignal, expectedRoomId?: string) {
    if (!/^\d{6}$/.test(code)) throw Error("请输入六位房间码");
    signal?.throwIfAborted();
    const cancelled = () => this.cancelJoin(code);
    signal?.addEventListener("abort", cancelled, { once: true });
    let guest: Guest;
    try {
      guest = await this.connect(code);
    } finally {
      signal?.removeEventListener("abort", cancelled);
    }
    signal?.throwIfAborted();
    if (this.attempt?.target === code) this.attempt.progress.stage = "authenticating";
    const challenge = challengeSchema.parse(await guest.client.challenge(undefined, { signal }));
    if (expectedRoomId && challenge.roomId !== expectedRoomId) {
      this.cancelJoin(code);
      throw new Error("房间码属于另一个房间，请输入原房间的新房间码");
    }
    const { context, proof } = await this.rooms.joinIdentity(
      challenge,
      guest.peer.identityBinding(),
    );
    const reply = await guest.client.join(proof, { signal });
    signal?.throwIfAborted();
    if (reply.status === "rejected") {
      this.cancelJoin(code);
      return reply;
    }
    if (this.attempt?.target === code)
      this.attempt.progress.stage = reply.status === "approved" ? "connected" : "approval";
    if (reply.status !== "approved") return reply;
    if (existsSync(join(context.sessionsRoot, reply.roomId))) {
      this.cancelJoin(code);
      throw Error("本机已有同名存档，不能作为访客加入");
    }
    if (!guest.approved) {
      guest.approved = true;
      guest.roomId = reply.roomId;
      clearTimeout(guest.timer);
      const remote: Remote = {
        transport: "p2p",
        base: `p2p:${code}`,
        token: reply.token,
        link: guest.link,
        closed: false,
        controller: new AbortController(),
        request: (path, options) => fetchResource(guest.resources, path, options),
        close: () => {
          guest.coordinator.close();
          if (this.guest === guest) this.guest = undefined;
        },
      };
      this.rooms.attachRemote(reply.roomId, remote);
      void guest.client
        .waitDisconnect(undefined, { signal: remote.controller.signal })
        .then((reason) => {
          guest.disconnectReason = reason;
          this.rooms.markDisconnected(reply.roomId, remote, reason);
          guest.peer.close();
        })
        .catch(() => undefined);
      if (guest.peer.isClosed)
        this.rooms.markDisconnected(reply.roomId, remote, guest.disconnectReason ?? "network");
    }
    await this.rooms.remember(reply.roomId, code);
    return reply;
  }
  cancelJoin(code?: string) {
    if (code && this.guest?.code !== code && this.joining?.code !== code) return;
    if (this.guest?.approved) return;
    this.joinGeneration++;
    if (this.guest) {
      clearTimeout(this.guest.timer);
      this.guest.coordinator.close();
      this.guest = undefined;
    }
    this.joining?.cancel();
    this.joining = undefined;
    if (
      this.attempt &&
      (code ? this.attempt.target === code : this.attempt.target !== this.hostingRoomId)
    )
      this.attempt = undefined;
  }
  stop(roomId: string) {
    if (this.hosted?.roomId === roomId || this.hostingRoomId === roomId) this.hostGeneration++;
    if (this.hosted?.roomId === roomId) {
      const coordinator = this.hosted.coordinator;
      this.hosted = undefined;
      for (const [id, peer] of coordinator.peers) {
        if (this.gracefullyClosing.has(peer)) coordinator.peers.delete(id);
      }
      coordinator.close();
      this.rooms.notify(roomId);
    }
  }
  close() {
    this.hostGeneration++;
    this.joinGeneration++;
    if (this.hosted) this.stop(this.hosted.roomId);
    for (const [peer, timer] of [...this.gracefullyClosing]) {
      clearTimeout(timer);
      this.gracefullyClosing.delete(peer);
      peer.close();
    }
    if (this.guest) {
      clearTimeout(this.guest.timer);
      this.guest.coordinator.close();
      this.guest = undefined;
    }
    this.joining?.cancel();
    this.joining = undefined;
    this.attempt = undefined;
  }
}
