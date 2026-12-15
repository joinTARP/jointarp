import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { networkInterfaces } from "node:os";
import { join } from "node:path";

import { readRoomState } from "@jointarp/core/node/sessions/session-store";
import { structuredFile } from "@jointarp/core/node/storage/structured-file";
import { type Player } from "@jointarp/core/shared/game";
import { RPCLink } from "@orpc/client/websocket";
import { ORPCError, type Router } from "@orpc/server";
import { RPCHandler } from "@orpc/server/websocket";
import type { Server, ServerWebSocket } from "bun";
import { z } from "zod";

import type { DisconnectReason, ModuleSyncProgress } from "../../shared/online-progress";
import type { DesktopRpcContext } from "../desktop-rpc-context";
import { resolveMediaRequestFile } from "../media-path";
import {
  challengeSchema,
  createChallenge,
  proofSchema,
  roomIdentity,
  verifyProof,
  type IdentityChallenge,
} from "../online/identity";
import { OnlineRooms } from "../online/rooms";
import {
  loadLocalSession,
  loadLocalSessionModuleResources,
} from "../sessions/local-room-resources";
import { ModuleCache, ModulePublisher } from "./module-cache";

const secretSchema = z.string().regex(/^[a-f0-9]{64}$/);
const joinSchema = proofSchema;
const replySchema = z.object({
  status: z.enum(["pending", "approved", "rejected"]),
  roomId: z.string().uuid(),
  token: secretSchema,
});
const token = () => randomBytes(32).toString("hex");

const allowedSessions = new Set([
  "sessions.module.resources",
  "sessions.display.get",
  "sessions.details",
  "sessions.notes.get",
  "sessions.notes.save",
  "sessions.ai.get",
  "sessions.companion.get",
  "sessions.companion.reclaim",
]);
export function assertLanAccess(path: readonly string[], input: unknown, roomId: string) {
  const name = path.join(".");
  if (
    !(name.startsWith("game.") || allowedSessions.has(name)) ||
    !input ||
    typeof input !== "object" ||
    !("roomId" in input) ||
    input.roomId !== roomId
  )
    throw new ORPCError("FORBIDDEN", { message: "无法访问此房间或操作" });
  if (["game.launch.open", "game.launch.chooseStart"].includes(name))
    throw new ORPCError("FORBIDDEN", { message: "请由房主操作" });
}

function isPrivateIPv4(host: string) {
  const parts = host.split(".");
  if (parts.length !== 4 || parts.some((part) => !/^(0|[1-9]\d{0,2})$/.test(part) || +part > 255))
    return false;
  const [a, b] = parts.map(Number);
  return (
    a === 10 ||
    a === 127 ||
    (a === 192 && b === 168) ||
    (a === 172 && b! >= 16 && b! <= 31) ||
    (a === 169 && b === 254)
  );
}
export function lanAddress(address: string) {
  const match = /^(\d+\.\d+\.\d+\.\d+):(\d{1,5})$/.exec(address.trim());
  if (!match || !isPrivateIPv4(match[1]!) || +match[2]! < 1 || +match[2]! > 65535)
    throw new Error("请输入内网 IPv4 地址和端口，例如 192.168.1.10:8765");
  return `http://${match[1]}:${+match[2]!}`;
}

const MAX_LAN_RECONNECT_ATTEMPTS = 3;
const LAN_MEMBER_IDLE_TTL_MS = 60_000;
const P2P_RESOURCE_CONCURRENCY = 3;

class ConcurrencyLimiter {
  private active = 0;
  private queue: Array<{
    resolve: () => void;
    onAbort?: () => void;
    signal?: AbortSignal;
  }> = [];
  constructor(private readonly limit: number) {}
  acquire(signal?: AbortSignal): Promise<() => void> {
    if (signal?.aborted)
      return Promise.reject(signal.reason ?? new DOMException("已取消", "AbortError"));
    if (this.active < this.limit) {
      this.active++;
      return Promise.resolve(this.createRelease());
    }
    return new Promise<() => void>((resolve, reject) => {
      const entry: (typeof this.queue)[number] = {
        resolve: () => {
          if (entry.onAbort) entry.signal?.removeEventListener("abort", entry.onAbort);
          resolve(this.createRelease());
        },
        signal,
      };
      if (signal) {
        entry.onAbort = () => {
          const index = this.queue.indexOf(entry);
          if (index !== -1) this.queue.splice(index, 1);
          reject(signal.reason ?? new DOMException("已取消", "AbortError"));
        };
        signal.addEventListener("abort", entry.onAbort, { once: true });
      }
      this.queue.push(entry);
    });
  }
  private createRelease() {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const next = this.queue.shift();
      if (next) next.resolve();
      else this.active--;
    };
  }
}

export type PeerOwner = {
  close(reason?: DisconnectReason): void;
};
export type Member = {
  player: Player;
  proof: string;
  token: string;
  status: "pending" | "approved" | "rejected";
  expires: number;
  idleExpires?: number;
  onDecision?: (approve: boolean) => void;
};
type SocketData = { member: Member; context: DesktopRpcContext };
export type Hosted = {
  roomId: string;
  server?: Server<SocketData>;
  context: DesktopRpcContext;
  admit: (player: Player, proof: string) => Promise<z.infer<typeof replySchema>>;
  request: (request: Request, server?: Server<SocketData>) => Promise<Response | undefined>;
  members: Map<string, Member>;
  sockets: Set<ServerWebSocket<SocketData>>;
  peerOwners: Map<string, PeerOwner>;
};
export type Remote = {
  transport: "lan" | "p2p";
  base: string;
  token: string;
  link: Pick<RPCLink<object>, "call">;
  request?: (path: string, options: RequestInit) => Promise<Response>;
  close?: () => void;
  socket?: WebSocket;
  closed: boolean;
  disconnectReason?: DisconnectReason;
  controller: AbortController;
};

export type LanStatus = {
  remote: boolean;
  hosting: boolean;
  connection: "connected" | "disconnected" | "local";
  disconnectReason?: DisconnectReason | null;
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

export class LanService {
  private hosted?: Hosted;
  private readonly remotes = new Map<string, Remote>();
  private readonly listeners = new Map<string, Set<() => void>>();
  private readonly syncProgresses = new Map<string, ModuleSyncProgress>();
  private readonly p2pLimiters = new WeakMap<Remote, ConcurrencyLimiter>();
  private readonly identity;
  private readonly modules: ModuleCache;
  readonly online: OnlineRooms;
  constructor(
    directory: string,
    private readonly context: () => Promise<DesktopRpcContext>,
    private readonly router: Router<DesktopRpcContext>,
    onlineOptions?: { coordinatorUrl: string; iceServers?: string[] },
  ) {
    this.online = new OnlineRooms(this, router, onlineOptions);
    this.modules = new ModuleCache(join(directory, "cache", "room-modules"));
    this.identity = roomIdentity(directory);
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
  nextPendingExpiry(roomId: string): number | null {
    const hosted = this.hosted?.roomId === roomId ? this.hosted : undefined;
    if (!hosted) return null;
    let earliest: number | null = null;
    for (const member of hosted.members.values()) {
      if (member.status !== "pending") continue;
      if (earliest === null || member.expires < earliest) earliest = member.expires;
    }
    return earliest;
  }
  status(roomId: string): LanStatus {
    this.prune(false);
    const hosted = this.hosted?.roomId === roomId ? this.hosted : undefined;
    const online = this.online.status(roomId);
    const remote = this.remotes.get(roomId);
    return {
      remote: Boolean(remote),
      hosting: Boolean(hosted?.server || online),
      connection: remote?.closed
        ? ("disconnected" as const)
        : remote
          ? ("connected" as const)
          : ("local" as const),
      disconnectReason: remote?.closed ? (remote.disconnectReason ?? "network") : null,
      syncProgress: this.syncProgresses.get(roomId) ?? null,
      online,
      addresses: hosted?.server
        ? Object.values(networkInterfaces()).flatMap(
            (entries) =>
              entries
                ?.filter(
                  (entry) =>
                    entry.family === "IPv4" && !entry.internal && isPrivateIPv4(entry.address),
                )
                .map((entry) => `${entry.address}:${hosted.server!.port}`) ?? [],
          )
        : [],
      pending: hosted
        ? [...hosted.members.values()]
            .filter((member) => member.status === "pending")
            .map((member) => ({ id: member.token, nickname: member.player.nickname }))
        : [],
    };
  }
  private proofsFile(root: string, roomId: string) {
    return structuredFile(join(root, roomId, "lan-members.json"), {
      validate: z.record(z.string(), secretSchema).parse,
      missing: () => ({}),
      fileMode: 0o600,
    });
  }
  private prune(emit = true) {
    if (!this.hosted) return;
    const now = Date.now();
    let changed = false;
    for (const [key, member] of this.hosted.members) {
      if (member.status !== "approved" && member.expires < now) {
        this.hosted.members.delete(key);
        changed = true;
      } else if (
        member.status === "approved" &&
        member.idleExpires !== undefined &&
        member.idleExpires <= now &&
        !this.hosted.peerOwners.has(key) &&
        ![...this.hosted.sockets].some((socket) => socket.data.member === member)
      ) {
        this.hosted.members.delete(key);
        changed = true;
      }
    }
    if (changed && emit) this.notify(this.hosted.roomId);
  }
  async host(roomId: string) {
    await this.prepareHost(roomId, true);
    return this.status(roomId);
  }
  async prepareHost(roomId: string, lan: boolean): Promise<Hosted> {
    if (this.remotes.has(roomId)) throw new Error("只有房主可以开放联机");
    if (this.hosted) {
      if (this.hosted.roomId !== roomId) throw new Error("请先停止另一个房间的联机");
      if (lan && !this.hosted.server) throw new Error("请先停止互联网联机，再开放内网房间");
      if (!lan && this.hosted.server) throw new Error("请先停止内网联机，再开放互联网房间");
      return this.hosted;
    }
    const context = await this.context();
    const session = await loadLocalSession(context.sessionsRoot, roomId);
    if (session.room.status !== "active") throw new Error("请先重新开启冒险");
    const existing = this.hosted as Hosted | undefined;
    if (existing) {
      if (existing.roomId !== roomId) throw new Error("请先停止另一个房间的联机");
      if (lan && !existing.server) throw new Error("请先停止互联网联机，再开放内网房间");
      if (!lan && existing.server) throw new Error("请先停止内网联机，再开放互联网房间");
      throw new Error(lan ? "内网联机已经开放" : "互联网房间已经开放");
    }
    const publisher = new ModulePublisher(
      join(context.sessionsRoot, roomId, "module"),
      () => loadLocalSessionModuleResources(context.sessionsRoot, roomId),
      async () => (await readRoomState(context.sessionsRoot, roomId)).state.room,
    );
    const members = new Map<string, Member>();
    const sockets = new Set<ServerWebSocket<SocketData>>();
    const handler = new RPCHandler(this.router, {
      clientInterceptors: [
        ({ path, input, next }) => {
          assertLanAccess(path, input, roomId);
          return next();
        },
      ],
    });
    const proofs = this.proofsFile(context.sessionsRoot, roomId);
    const admit: Hosted["admit"] = async (player, proof) => {
      this.prune();
      if (player.id === context.player.id)
        throw new ORPCError("FORBIDDEN", { message: "玩家身份与房主相同" });
      const saved = (await proofs.read())[player.id];
      if (this.hosted?.members !== members) throw Error("房间已关闭");
      if (saved && saved !== proof)
        throw new ORPCError("FORBIDDEN", { message: "玩家身份无法验证" });
      let member = [...members.values()].find(
        (entry) => entry.player.id === player.id && entry.proof === proof,
      );
      let added = false;
      if (!member) {
        if (members.size >= 32) throw new ORPCError("TOO_MANY_REQUESTS");
        member = {
          player,
          proof,
          token: token(),
          status: saved ? "approved" : "pending",
          expires: Date.now() + 120_000,
        };
        members.set(member.token, member);
        added = true;
      } else if (member.status === "approved") {
        member.idleExpires = undefined;
      }
      if (member.status === "approved") await context.chat.registerMember(roomId, player);
      if (added) this.notify(roomId);
      return { status: member.status, roomId, token: member.token };
    };
    const challenges = new Map<string, number>();
    const request: Hosted["request"] = async (request, server) => {
      try {
        if (this.hosted?.members !== members) return new Response(null, { status: 410 });
        if (request.headers.has("origin")) return new Response(null, { status: 403 });
        const url = new URL(request.url);
        if (request.method === "GET" && url.pathname === "/challenge") {
          for (const [nonce, expires] of challenges)
            if (expires < Date.now()) challenges.delete(nonce);
          if (challenges.size >= 64) return new Response(null, { status: 429 });
          const challenge = createChallenge(roomId);
          challenges.set(challenge.nonce, Date.now() + 30_000);
          return Response.json(challenge);
        }
        if (request.method === "POST" && url.pathname === "/join") {
          const input = joinSchema.parse(await request.json());
          const expires = challenges.get(input.nonce);
          challenges.delete(input.nonce);
          if (!expires || expires < Date.now()) return new Response(null, { status: 403 });
          const proof = verifyProof(input, { roomId, nonce: input.nonce }, "lan");
          return Response.json(await admit(input.player, proof));
        }
        const member = members.get(
          request.headers.get("authorization")?.replace(/^Bearer /, "") ?? "",
        );
        if (!member || member.status !== "approved") return new Response(null, { status: 403 });
        if (request.method === "GET" && url.pathname.startsWith("/module/"))
          return await publisher.handle(request);
        if (request.method === "DELETE" && url.pathname === "/leave") {
          members.delete(member.token);
          for (const socket of sockets)
            if (socket.data.member === member) socket.close(1000, "玩家已离开");
          this.notify(roomId);
          return new Response(null, { status: 204 });
        }
        if (request.method === "GET" && url.pathname === "/rpc") {
          if (sockets.size >= 64) return new Response(null, { status: 429 });
          if (
            server?.upgrade(request, {
              data: { member, context: { ...context, player: member.player, isHost: false } },
            })
          )
            return;
        }
        if (["GET", "HEAD"].includes(request.method) && url.pathname.startsWith("/media/")) {
          const scope = decodeURIComponent(url.pathname.slice(7));
          if (scope !== `room:${roomId}` && scope !== `room-module:${roomId}`)
            return new Response(null, { status: 403 });
          const file = await resolveMediaRequestFile(
            `tarp://document/${encodeURIComponent(scope)}${url.search}`,
          );
          if (file) {
            const moduleHash = await publisher.imageHash(file);
            if (moduleHash && request.headers.get("If-None-Match") === `"${moduleHash}"`)
              return new Response(null, {
                status: 304,
                headers: { ETag: `"${moduleHash}"`, "Content-Type": Bun.file(file).type },
              });
            return new Response(request.method === "HEAD" ? null : Bun.file(file), {
              headers: {
                "Cache-Control": "no-store",
                "X-Content-Type-Options": "nosniff",
                "Content-Type": Bun.file(file).type,
                ...(moduleHash ? { ETag: `"${moduleHash}"` } : {}),
              },
            });
          }
        }
        return new Response(null, { status: 404 });
      } catch (error) {
        return new Response("连接请求无效", {
          status: error instanceof ORPCError && error.code === "FORBIDDEN" ? 403 : 400,
        });
      }
    };
    const server = lan
      ? Bun.serve<SocketData>({
          hostname: "0.0.0.0",
          port: 0,
          maxRequestBodySize: 4096,
          fetch: request,
          websocket: {
            maxPayloadLength: 1024 * 1024,
            open: (socket) => {
              sockets.add(socket);
              socket.data.member.idleExpires = undefined;
            },
            message: (socket, data) => {
              if (members.get(socket.data.member.token)?.status !== "approved") {
                socket.close(1008);
                return;
              }
              void handler
                .message(socket, data, { context: socket.data.context })
                .catch(() => socket.close(1011));
            },
            close: (socket) => {
              sockets.delete(socket);
              void handler.close(socket);
              const member = socket.data.member;
              if (member.status === "approved") {
                let hasActiveSocket = false;
                for (const other of sockets) {
                  if (other.data.member === member) {
                    hasActiveSocket = true;
                    break;
                  }
                }
                if (!hasActiveSocket) member.idleExpires = Date.now() + LAN_MEMBER_IDLE_TTL_MS;
              }
            },
          },
        })
      : undefined;
    this.hosted = {
      roomId,
      server,
      members,
      sockets,
      context,
      request,
      admit,
      peerOwners: new Map(),
    };
    if (lan) this.notify(roomId);
    return this.hosted;
  }
  abandonHost(host: Hosted) {
    if (this.hosted === host && !host.server && !this.online.status(host.roomId))
      this.stop(host.roomId);
  }
  async decide(roomId: string, id: string, approve: boolean) {
    const hosted = this.hosted;
    const member = hosted?.roomId === roomId ? hosted.members.get(id) : undefined;
    if (!member || member.status !== "pending" || member.expires < Date.now())
      throw new Error("申请已失效");
    if (approve) {
      const context = await this.context();
      const proofs = this.proofsFile(context.sessionsRoot, roomId);
      await proofs.update((saved) => {
        if (saved[member.player.id] && saved[member.player.id] !== member.proof)
          throw new Error("玩家身份冲突，请拒绝此申请");
        return { ...saved, [member.player.id]: member.proof };
      });
    }
    if (!hosted || this.hosted !== hosted || hosted.members.get(id) !== member)
      throw Error("申请已失效");
    if (approve) await hosted.context.chat.registerMember(roomId, member.player);
    member.status = approve ? "approved" : "rejected";
    member.onDecision?.(approve);
    this.notify(roomId);
    return this.status(roomId);
  }
  async recent() {
    const context = await this.context();
    return this.recentFile(context.sessionsRoot).read();
  }
  async forgetRecent(roomId: string) {
    const context = await this.context();
    await this.recentFile(context.sessionsRoot).update((records) =>
      records.filter((record) => record.roomId !== roomId),
    );
    const remote = this.remotes.get(roomId);
    if (!remote || remote.closed) await this.modules.forgetRoom(roomId);
  }
  private recentFile(root: string) {
    return structuredFile(join(root, "recent-joined.json"), {
      validate: z.array(
        z.object({
          roomId: z.string().uuid(),
          name: z.string(),
          target: z.string(),
          joinedAt: z.string(),
        }),
      ).parse,
      missing: () => [],
      fileMode: 0o600,
    });
  }
  async remember(roomId: string, target: string) {
    const context = await this.context();
    const file = this.recentFile(context.sessionsRoot);
    await file.update((records) => {
      const before = records.find((item) => item.roomId === roomId);
      return [
        { roomId, target, name: before?.name ?? "加入的冒险", joinedAt: new Date().toISOString() },
        ...records.filter((item) => item.roomId !== roomId),
      ];
    });
  }
  async removeMember(roomId: string, playerId: string) {
    const context = await this.context();
    if (this.remotes.has(roomId) || playerId === context.player.id)
      throw new Error("不能移除此成员");
    await context.chat.removeMember(roomId, playerId);
    const proofs = this.proofsFile(context.sessionsRoot, roomId);
    await proofs.update((saved) => {
      delete saved[playerId];
      return saved;
    });
    const hosted = this.hosted?.roomId === roomId ? this.hosted : undefined;
    for (const [id, member] of hosted?.members ?? []) {
      if (member.player.id !== playerId) continue;
      member.status = "rejected";
      hosted!.members.delete(id);
      for (const socket of hosted!.sockets)
        if (socket.data.member === member) socket.close(1008, "已被移出房间");
      hosted!.peerOwners.get(id)?.close("kicked");
    }
    this.notify(roomId);
  }
  async join(address: string, signal?: AbortSignal, expectedRoomId?: string) {
    const base = lanAddress(address);
    const context = await this.context();
    const challengeResponse = await fetch(`${base}/challenge`, {
      redirect: "error",
      signal: signal
        ? AbortSignal.any([signal, AbortSignal.timeout(5000)])
        : AbortSignal.timeout(5000),
    });
    if (!challengeResponse.ok) throw Error("无法获取房间身份挑战");
    const challenge = challengeSchema.parse(await challengeResponse.json());
    if (expectedRoomId && challenge.roomId !== expectedRoomId)
      throw new Error("连接信息属于另一个房间，请输入原房间的新地址");
    const proof = await this.identity.prove(context.player, challenge, "lan");
    const response = await fetch(`${base}/join`, {
      method: "POST",
      redirect: "error",
      signal: signal
        ? AbortSignal.any([signal, AbortSignal.timeout(5000)])
        : AbortSignal.timeout(5000),
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(proof),
    });
    if (!response.ok)
      throw new Error(
        response.status === 403
          ? "玩家身份无法验证，不能加入"
          : "无法加入，请确认房主已开放内网联机",
      );
    const reply = replySchema.parse(await response.json());
    signal?.throwIfAborted();
    if (reply.status !== "approved") return { status: reply.status, roomId: reply.roomId };
    if (existsSync(join(context.sessionsRoot, reply.roomId)))
      throw new Error("本机已有同名存档，不能作为访客加入");
    const existing = this.remotes.get(reply.roomId);
    if (existing) this.disconnect(reply.roomId, false);
    if (!this.remotes.has(reply.roomId)) {
      const remote: Remote = {
        transport: "lan",
        base,
        token: reply.token,
        closed: false,
        controller: new AbortController(),
        link: new RPCLink({
          connectOnInit: true,
          connect: (info) => {
            if (remote.closed) throw new Error("已离开内网房间");
            const Socket = WebSocket as unknown as new (
              url: string,
              options: Bun.WebSocketOptions,
            ) => WebSocket;
            let socket: WebSocket;
            try {
              socket = new Socket(`${base.replace("http:", "ws:")}/rpc`, {
                headers: { Authorization: `Bearer ${reply.token}` },
              });
            } catch (error) {
              if (info.attempt >= MAX_LAN_RECONNECT_ATTEMPTS)
                this.markDisconnected(reply.roomId, remote, "network");
              throw error;
            }
            remote.socket = socket;
            let opened = false;
            socket.addEventListener(
              "open",
              () => {
                opened = true;
              },
              { once: true },
            );
            socket.addEventListener(
              "close",
              (event) => {
                if (remote.closed || this.remotes.get(reply.roomId) !== remote) return;
                if (event.code === 1008) {
                  this.markDisconnected(reply.roomId, remote, "kicked");
                  return;
                }
                if (event.code === 1001) {
                  this.markDisconnected(reply.roomId, remote, "host_closed");
                  return;
                }
                if (!opened && info.attempt >= MAX_LAN_RECONNECT_ATTEMPTS) {
                  this.markDisconnected(reply.roomId, remote, "network");
                }
              },
              { once: true },
            );
            return socket;
          },
          reconnect: {
            enabled: true,
            maxAttempt: MAX_LAN_RECONNECT_ATTEMPTS,
            delay: (info) => (remote.closed ? 0 : info.attempt === 1 ? 0 : 2_000),
          },
        }),
      };
      this.remotes.set(reply.roomId, remote);
      this.notify(reply.roomId);
    }
    await this.remember(reply.roomId, address.trim());
    return { status: reply.status, roomId: reply.roomId };
  }
  async joinIdentity(challenge: IdentityChallenge, binding: string) {
    const context = await this.context();
    return { context, proof: await this.identity.prove(context.player, challenge, binding) };
  }
  markDisconnected(roomId: string, remote: Remote, reason: DisconnectReason = "network") {
    if (this.remotes.get(roomId) !== remote || remote.closed) return;
    remote.closed = true;
    remote.disconnectReason = reason;
    remote.controller.abort();
    this.notify(roomId);
  }
  attachRemote(roomId: string, remote: Remote) {
    this.disconnect(roomId);
    this.remotes.set(roomId, remote);
    this.notify(roomId);
  }
  private async requestRemote(
    remote: Remote,
    path: string,
    options: RequestInit,
  ): Promise<Response> {
    if (!remote.request) {
      return fetch(`${remote.base}${path}`, {
        ...options,
        redirect: "error",
        headers: { Authorization: `Bearer ${remote.token}`, ...options.headers },
      });
    }
    if (remote.transport !== "p2p") return remote.request(path, options);
    let limiter = this.p2pLimiters.get(remote);
    if (!limiter) {
      limiter = new ConcurrencyLimiter(P2P_RESOURCE_CONCURRENCY);
      this.p2pLimiters.set(remote, limiter);
    }
    const release = await limiter.acquire(options.signal ?? undefined);
    try {
      const response = await remote.request(path, options);
      if (!response.body) {
        release();
        return response;
      }
      const reader = response.body.getReader();
      let finished = false;
      const done = () => {
        if (finished) return;
        finished = true;
        release();
      };
      const trackedBody = new ReadableStream<Uint8Array>(
        {
          async pull(controller) {
            try {
              const next = await reader.read();
              if (next.done) {
                done();
                controller.close();
                return;
              }
              controller.enqueue(next.value);
            } catch (error) {
              done();
              controller.error(error);
            }
          },
          async cancel(reason) {
            try {
              await reader.cancel(reason);
            } finally {
              done();
            }
          },
        },
        { highWaterMark: 0 },
      );
      return new Response(trackedBody, {
        status: response.status,
        statusText: response.statusText,
        headers: response.headers,
      });
    } catch (error) {
      release();
      throw error;
    }
  }
  remote(roomId: string) {
    return this.remotes.get(roomId);
  }
  async moduleResources(roomId: string, signal?: AbortSignal) {
    const remote = this.remotes.get(roomId);
    if (!remote) throw new Error("尚未连接房间");
    const cancellation = AbortSignal.any([remote.controller.signal, ...(signal ? [signal] : [])]);
    let resources;
    try {
      resources = await this.modules.sync(
        roomId,
        (path, headers) =>
          this.requestRemote(remote, path, {
            redirect: "error",
            headers: {
              Authorization: `Bearer ${remote.token}`,
              "Accept-Encoding": "gzip",
              ...headers,
            },
            signal: AbortSignal.any([cancellation, AbortSignal.timeout(120_000)]),
          }),
        cancellation,
        (progress) => {
          this.syncProgresses.set(roomId, progress);
          this.notify(roomId);
        },
      );
    } finally {
      if (this.syncProgresses.delete(roomId)) this.notify(roomId);
    }
    const context = await this.context();
    await this.recentFile(context.sessionsRoot).update((records) =>
      records.map((record) =>
        record.roomId === roomId ? { ...record, name: resources.room.name } : record,
      ),
    );
    return resources;
  }
  async media(source: string, method: string): Promise<Response | undefined> {
    const url = new URL(source);
    const scope = decodeURIComponent(url.pathname.slice(1));
    const roomId = scope.replace(/^room(?:-module)?:/, "");
    const remote = this.remotes.get(roomId);
    if (!remote) return undefined;
    try {
      const target = `/media/${encodeURIComponent(scope)}${url.search}`;
      const candidate = await this.modules.imageCandidate(roomId, url);
      const response = await this.requestRemote(remote, target, {
        method,
        redirect: "error",
        headers: {
          Authorization: `Bearer ${remote.token}`,
          ...(candidate ? { "If-None-Match": `"${candidate.hash}"` } : {}),
        },
        signal: AbortSignal.any([
          remote.controller.signal,
          AbortSignal.timeout(remote.transport === "p2p" ? 30_000 : 10_000),
        ]),
      });
      if (response.status === 304 && candidate) {
        await response.body?.cancel().catch(() => undefined);
        return new Response(method === "HEAD" ? null : Bun.file(candidate.file), {
          headers: {
            "Content-Type": response.headers.get("Content-Type") ?? "application/octet-stream",
            "Cache-Control": "no-store",
            "X-Content-Type-Options": "nosniff",
          },
        });
      }
      return response;
    } catch {
      return new Response(null, { status: 502 });
    }
  }
  private disconnect(roomId: string, leave = true) {
    const remote = this.remotes.get(roomId);
    if (!remote) return;
    remote.closed = true;
    remote.controller.abort();
    remote.socket?.close();
    remote.close?.();
    this.remotes.delete(roomId);
    this.syncProgresses.delete(roomId);
    if (leave && remote.transport === "lan")
      void fetch(`${remote.base}/leave`, {
        method: "DELETE",
        redirect: "error",
        signal: AbortSignal.timeout(2000),
        headers: { Authorization: `Bearer ${remote.token}` },
      }).catch(() => undefined);
    this.notify(roomId);
  }
  stop(roomId: string) {
    let changed = false;
    if (this.hosted?.roomId === roomId) {
      const hosted = this.hosted;
      this.hosted = undefined;
      changed = true;
      hosted.members.clear();
      for (const peer of hosted.peerOwners.values()) peer.close("host_closed");
      hosted.peerOwners.clear();
      for (const socket of hosted.sockets) socket.close(1001, "房主已停止内网联机");
      if (hosted.server) {
        const server = hosted.server;
        void server.stop(false);
        setTimeout(() => void server.stop(true), 200).unref?.();
      }
    }
    this.online.stop(roomId);
    this.disconnect(roomId);
    if (changed) this.notify(roomId);
  }
  close() {
    if (this.hosted) this.stop(this.hosted.roomId);
    this.online.close();
    for (const roomId of [...this.remotes.keys()]) this.disconnect(roomId);
  }
}
