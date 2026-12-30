import { randomBytes } from "node:crypto";
import { join } from "node:path";

import { readRoomState } from "@jointarp/core/node/sessions/session-store";
import { structuredFile } from "@jointarp/core/node/storage/structured-file";
import type { Player } from "@jointarp/core/shared/game";
import { os, ORPCError, type Router } from "@orpc/server";
import { RPCHandler } from "@orpc/server/message-port";
import { z } from "zod";

import type { DisconnectReason } from "../../shared/online-progress";
import type { DesktopRpcContext } from "../desktop-rpc-context";
import { ModulePublisher } from "../lan/module-cache";
import { assertRemoteAccess } from "../lan/route-access";
import { resolveMediaRequestFile } from "../media-path";
import {
  loadLocalSession,
  loadLocalSessionModuleResources,
} from "../sessions/local-room-resources";
import {
  createChallenge,
  hostNonceSchema,
  proofSchema,
  roomIdentity,
  verifyProof,
} from "./identity";
import type { NativePeer } from "./native-peer";
import { resourceRouter, type ResourceHandler } from "./resources";

const secretSchema = z.string().regex(/^[a-f0-9]{64}$/);
export const joinReplySchema = z.object({
  status: z.enum(["pending", "approved", "rejected"]),
  roomId: z.string().uuid(),
});
export type JoinReply = z.infer<typeof joinReplySchema>;

const MAX_MEMBERS = 32;
/** 单个房间同时保持的加密连接上限，与协调服务的房间名额一致。 */
export const MAX_ROOM_CONNECTIONS = 16;
const AUTH_TIMEOUT_MS = 15_000;
const APPROVAL_TIMEOUT_MS = 120_000;
const GRACEFUL_CLOSE_MS = 150;

/** 已批准玩家的公钥指纹，按冒险保存；移除成员时删除。 */
export function memberProofs(sessionsRoot: string, roomId: string) {
  return structuredFile(join(sessionsRoot, roomId, "lan-members.json"), {
    validate: z.record(z.string(), secretSchema).parse,
    missing: () => ({}),
    fileMode: 0o600,
  });
}

export type Member = {
  /** 仅房主本机使用的申请编号，不发送给访客。 */
  id: string;
  player: Player;
  proof: string;
  status: "pending" | "approved" | "rejected";
  expires: number;
  onDecision?: (approve: boolean) => void;
};
type PeerOwner = { close(reason?: DisconnectReason): void };
const procedure = os.$context<DesktopRpcContext>();

/** 一个房间的房主侧接入：成员审批、身份验证、受限 RPC 与资源通道，与建连方式无关。 */
export class RoomHost {
  readonly members = new Map<string, Member>();
  private readonly peerOwners = new Map<string, PeerOwner>();
  private readonly peers = new Set<NativePeer>();
  private readonly closingPeers = new Set<NativePeer>();
  private readonly publisher: ModulePublisher;
  private readonly identity;
  private readonly proofs;
  private stopped = false;
  static async open(options: {
    roomId: string;
    context: DesktopRpcContext;
    directory: string;
    router: Router<DesktopRpcContext>;
    onChange: () => void;
  }) {
    const session = await loadLocalSession(options.context.sessionsRoot, options.roomId);
    if (session.room.status !== "active") throw new Error("请先重新开启冒险");
    return new RoomHost(options);
  }
  private constructor(
    private readonly options: {
      roomId: string;
      context: DesktopRpcContext;
      directory: string;
      router: Router<DesktopRpcContext>;
      onChange: () => void;
    },
  ) {
    const { sessionsRoot } = options.context;
    this.publisher = new ModulePublisher(
      join(sessionsRoot, options.roomId, "module"),
      () => loadLocalSessionModuleResources(sessionsRoot, options.roomId),
      async () => (await readRoomState(sessionsRoot, options.roomId)).state.room,
    );
    this.identity = roomIdentity(options.directory);
    this.proofs = memberProofs(sessionsRoot, options.roomId);
  }
  get roomId() {
    return this.options.roomId;
  }
  get context() {
    return this.options.context;
  }
  /** 当前由本房间持有的加密连接数，含尚未认证的连接。 */
  get connections() {
    return this.peers.size;
  }
  get isStopped() {
    return this.stopped;
  }
  pending() {
    return [...this.members.values()]
      .filter((member) => member.status === "pending")
      .map((member) => ({ id: member.id, nickname: member.player.nickname }));
  }
  nextPendingExpiry(): number | null {
    let earliest: number | null = null;
    for (const member of this.members.values()) {
      if (member.status !== "pending") continue;
      if (earliest === null || member.expires < earliest) earliest = member.expires;
    }
    return earliest;
  }
  prune(emit = true) {
    const now = Date.now();
    let changed = false;
    for (const [id, member] of this.members) {
      if (member.status !== "approved" && member.expires < now) {
        this.members.delete(id);
        changed = true;
      }
    }
    if (changed && emit) this.options.onChange();
  }
  private async admit(player: Player, proof: string): Promise<Member> {
    this.prune();
    const { context, roomId } = this.options;
    if (player.id === context.player.id)
      throw new ORPCError("FORBIDDEN", { message: "玩家身份与房主相同" });
    const saved = (await this.proofs.read())[player.id];
    if (this.stopped) throw Error("房间已关闭");
    if (saved && saved !== proof) throw new ORPCError("FORBIDDEN", { message: "玩家身份无法验证" });
    let member = [...this.members.values()].find(
      (entry) => entry.player.id === player.id && entry.proof === proof,
    );
    let added = false;
    if (!member) {
      if (this.members.size >= MAX_MEMBERS) throw new ORPCError("TOO_MANY_REQUESTS");
      member = {
        id: randomBytes(32).toString("hex"),
        player,
        proof,
        status: saved ? "approved" : "pending",
        expires: Date.now() + APPROVAL_TIMEOUT_MS,
      };
      this.members.set(member.id, member);
      added = true;
    }
    if (member.status === "approved") await context.chat.registerMember(roomId, player);
    if (added) this.options.onChange();
    return member;
  }
  async decide(id: string, approve: boolean) {
    const member = this.members.get(id);
    if (!member || member.status !== "pending" || member.expires < Date.now())
      throw new Error("申请已失效");
    if (approve) {
      await this.proofs.update((saved) => {
        if (saved[member.player.id] && saved[member.player.id] !== member.proof)
          throw new Error("玩家身份冲突，请拒绝此申请");
        return { ...saved, [member.player.id]: member.proof };
      });
    }
    if (this.stopped || this.members.get(id) !== member) throw Error("申请已失效");
    if (approve) await this.options.context.chat.registerMember(this.roomId, member.player);
    member.status = approve ? "approved" : "rejected";
    member.onDecision?.(approve);
    this.options.onChange();
  }
  /** 断开该玩家的现有连接并提示已被移出；持久身份由调用方删除。 */
  kick(playerId: string) {
    for (const [id, member] of this.members) {
      if (member.player.id !== playerId) continue;
      member.status = "rejected";
      this.members.delete(id);
      this.peerOwners.get(id)?.close("kicked");
    }
  }
  /** 模组发布与房间图片；路径已由资源通道限定为 `/module/` 或 `/media/` 前缀。 */
  private readonly resource: ResourceHandler = async (path, { method, etag, gzip }) => {
    try {
      const query = path.indexOf("?");
      const pathname = query === -1 ? path : path.slice(0, query);
      if (pathname.startsWith("/module/")) {
        if (method !== "GET") return new Response(null, { status: 405 });
        return await this.publisher.handle(path, { etag, gzip });
      }
      if (!pathname.startsWith("/media/")) return new Response(null, { status: 404 });
      const scope = decodeURIComponent(pathname.slice(7));
      if (scope !== `room:${this.roomId}` && scope !== `room-module:${this.roomId}`)
        return new Response(null, { status: 403 });
      const file = await resolveMediaRequestFile(
        `tarp://document/${encodeURIComponent(scope)}${query === -1 ? "" : path.slice(query)}`,
      );
      if (!file) return new Response(null, { status: 404 });
      const type = Bun.file(file).type;
      const moduleHash = await this.publisher.imageHash(file);
      if (moduleHash && etag === `"${moduleHash}"`)
        return new Response(null, {
          status: 304,
          headers: { ETag: `"${moduleHash}"`, "Content-Type": type },
        });
      return new Response(method === "HEAD" ? null : Bun.file(file), {
        headers: {
          "Cache-Control": "no-store",
          "X-Content-Type-Options": "nosniff",
          "Content-Type": type,
          ...(moduleHash ? { ETag: `"${moduleHash}"` } : {}),
        },
      });
    } catch {
      return new Response("资源请求无效", { status: 400 });
    }
  };
  /** 接管一条已交换信令的加密连接；连接在认证并获批前只能调用 `connection` 中的入房过程。 */
  attach(peer: NativePeer) {
    const { roomId, router } = this.options;
    let member: Member | undefined;
    let identity: string | undefined;
    const context = { ...this.options.context, player: { id: "", nickname: "" }, isHost: false };
    const challenge = createChallenge(roomId);
    let authenticated = false;
    let closing = false;
    let hostProved = false;
    let disconnectReason: DisconnectReason | undefined;
    const disconnect = Promise.withResolvers<DisconnectReason>();
    const decision = Promise.withResolvers<"approved" | "rejected">();
    void decision.promise.catch(() => undefined);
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
        if (member && this.peerOwners.get(member.id) === owner) this.peerOwners.delete(member.id);
        if (!reason || peer.isClosed) {
          peer.close();
          return;
        }
        // 先让访客的 waitDisconnect 收到原因，再关闭底层连接。
        disconnectReason = reason;
        disconnect.resolve(reason);
        this.closingPeers.add(peer);
        const timer = setTimeout(() => peer.close(), GRACEFUL_CLOSE_MS);
        timer.unref?.();
        peer.addEventListener("close", () => clearTimeout(timer), { once: true });
      },
    };
    const authorize = () => {
      if (
        !authenticated ||
        !member ||
        this.peerOwners.get(member.id) !== owner ||
        this.members.get(member.id) !== member ||
        member.status !== "approved"
      )
        throw new ORPCError("FORBIDDEN", { message: "尚未获得房主授权" });
    };
    const resources = resourceRouter(this.resource, authorize);
    const connection = {
      /** 访客先验证房主签名，再提交自己的身份；每条连接只签一次。 */
      hostProof: procedure
        .input(z.object({ nonce: hostNonceSchema }))
        .handler(async ({ input }) => {
          if (hostProved) throw new ORPCError("FORBIDDEN", { message: "房主身份已经证明" });
          hostProved = true;
          return this.identity.proveHost(roomId, input.nonce, peer.identityBinding());
        }),
      challenge: procedure.handler(() => challenge),
      join: procedure.input(proofSchema).handler(async ({ input }): Promise<JoinReply> => {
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
        const admitted = await this.admit(input.player, proof);
        if (peer.isClosed) throw new ORPCError("PRECONDITION_FAILED");
        if (this.members.get(admitted.id) !== admitted) throw new ORPCError("FORBIDDEN");
        member = admitted;
        const previous = this.peerOwners.get(admitted.id);
        this.peerOwners.set(admitted.id, owner);
        if (previous && previous !== owner) previous.close();
        admitted.onDecision = (approve) => {
          if (this.peerOwners.get(admitted.id) !== owner) return;
          if (approve) bind();
          else {
            clearTimeout(deadline);
            deadline = setTimeout(() => peer.close(), 5000);
          }
          decision.resolve(approve ? "approved" : "rejected");
        };
        if (first) {
          clearTimeout(deadline);
          deadline = setTimeout(expire, Math.max(0, admitted.expires - Date.now()));
        }
        if (admitted.status === "approved") bind();
        return { status: admitted.status, roomId };
      }),
      /** 待审批时在同一连接上等待房主决定；审批期限到期时连接关闭，调用随之失败。 */
      waitDecision: procedure.handler(async ({ signal }): Promise<JoinReply> => {
        if (!member) throw new ORPCError("FORBIDDEN", { message: "尚未提交加入申请" });
        if (member.status !== "pending") return { status: member.status, roomId };
        const status = await new Promise<"approved" | "rejected">((resolve, reject) => {
          const abort = () => reject(signal?.reason ?? Error("已取消"));
          if (signal?.aborted) return abort();
          signal?.addEventListener("abort", abort, { once: true });
          void decision.promise.then((value) => {
            signal?.removeEventListener("abort", abort);
            resolve(value);
          });
        });
        return { status, roomId };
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
    const unauthenticated = [
      "connection.hostProof",
      "connection.challenge",
      "connection.join",
      "connection.waitDecision",
    ];
    const handler = new RPCHandler(
      { ...router, connection },
      {
        clientInterceptors: [
          ({ path, procedure: called, input, next }) => {
            const name = path.join(".");
            if (name === "connection.waitDisconnect") {
              if (!authenticated) authorize();
              return next();
            }
            if (!unauthenticated.includes(name)) {
              authorize();
              if (path[0] !== "connection") assertRemoteAccess(called, input, roomId);
            }
            return next();
          },
        ],
      },
    );
    this.peers.add(peer);
    peer.addEventListener(
      "close",
      () => {
        this.peers.delete(peer);
        this.closingPeers.delete(peer);
      },
      { once: true },
    );
    void peer.ready.then(
      (port) => {
        deadline = setTimeout(expire, AUTH_TIMEOUT_MS);
        port.addEventListener(
          "close",
          () => {
            clearTimeout(deadline);
            resources.close();
            if (member && this.peerOwners.get(member.id) === owner) {
              this.peerOwners.delete(member.id);
              if (this.members.delete(member.id)) this.options.onChange();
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
    if (this.stopped) peer.close();
    return { connection, resources: resources.router };
  }
  /** 停止房间：已认证玩家收到 `host_closed` 后断开；`force` 用于应用退出时立即释放连接。 */
  stop(force = false) {
    if (!this.stopped) {
      this.stopped = true;
      this.members.clear();
      const owners = [...this.peerOwners.values()];
      this.peerOwners.clear();
      for (const owner of owners) owner.close(force ? undefined : "host_closed");
    }
    for (const peer of [...this.peers]) if (force || !this.closingPeers.has(peer)) peer.close();
  }
}
