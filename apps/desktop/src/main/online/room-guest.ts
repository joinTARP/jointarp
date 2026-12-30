import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";

import { structuredFile } from "@jointarp/core/node/storage/structured-file";
import { createORPCClient } from "@orpc/client";
import { RPCLink } from "@orpc/client/message-port";
import type { RouterClient } from "@orpc/server";
import { z } from "zod";

import type {
  DisconnectReason,
  ModuleSyncProgress,
  OnlineStage,
} from "../../shared/online-progress";
import type { DesktopRpcContext } from "../desktop-rpc-context";
import { ModuleCache } from "../lan/module-cache";
import { ConcurrencyLimiter } from "./concurrency-limiter";
import { challengeSchema, hostProofSchema, roomIdentity, verifyHostProof } from "./identity";
import type { NativePeer } from "./native-peer";
import { OnlineError } from "./online-error";
import { fetchResource } from "./resources";
import { joinReplySchema, type JoinReply, type RoomHost } from "./room-host";

const RESOURCE_CONCURRENCY = 3;
const APPROVAL_WAIT_MS = 120_000;

type PeerClient = RouterClient<ReturnType<RoomHost["attach"]>>;

/** 访客侧的远端房间；内网与互联网建连后都产出同一种对象。 */
export type Remote = {
  link: Pick<RPCLink<object>, "call">;
  fetchResource: (path: string, init: RequestInit) => Promise<Response>;
  closed: boolean;
  disconnectReason?: DisconnectReason;
  controller: AbortController;
  close: () => void;
};

/** 建连方式产出的加密连接；`close` 释放该方式额外持有的资源（如协调连接）。 */
export type GuestTransport = { peer: NativePeer; close: () => void };

type Connection = {
  target: string;
  transport: GuestTransport;
  link: RPCLink<object>;
  client: PeerClient["connection"];
  resources: PeerClient["resources"];
  approved: boolean;
  host?: { roomId: string; key: string };
  roomId?: string;
  disconnectReason?: DisconnectReason;
  timer: ReturnType<typeof setTimeout>;
};

const recentSchema = z.array(
  z.object({
    roomId: z.string().uuid(),
    name: z.string(),
    target: z.string(),
    joinedAt: z.string(),
    /** 首次加入时记住的房主公钥指纹（TOFU）。 */
    hostKey: z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .optional(),
  }),
);

const mismatch = () =>
  new OnlineError(
    "HOST_IDENTITY_MISMATCH",
    "房主身份与上次加入时不同，已拒绝连接。如确认房主更换了电脑或重装了应用，请先在最近加入中移除该房间再重新加入",
  );

/** 访客侧：建连后的双向认证、远端房间表、模组同步、图片代理与最近加入记录。 */
export class RoomGuest {
  private readonly remotes = new Map<string, Remote>();
  private readonly peers = new WeakMap<Remote, NativePeer>();
  private readonly syncProgresses = new Map<string, ModuleSyncProgress>();
  private readonly limiters = new WeakMap<Remote, ConcurrencyLimiter>();
  private readonly identity;
  private readonly modules: ModuleCache;
  private connection?: Connection;
  private joining?: { target: string; promise: Promise<Connection>; cancel: () => void };
  private generation = 0;
  constructor(
    directory: string,
    private readonly context: () => Promise<DesktopRpcContext>,
    private readonly notify: (roomId: string) => void,
  ) {
    this.identity = roomIdentity(directory);
    this.modules = new ModuleCache(join(directory, "cache", "room-modules"));
  }
  remote(roomId: string) {
    return this.remotes.get(roomId);
  }
  syncProgress(roomId: string) {
    return this.syncProgresses.get(roomId) ?? null;
  }
  private dropConnection(connection: Connection) {
    clearTimeout(connection.timer);
    connection.transport.close();
    if (this.connection === connection) this.connection = undefined;
  }
  /** 同一目标的轮询复用待审批连接；换目标时取消原申请。 */
  private async connect(
    target: string,
    open: (signal: AbortSignal) => Promise<GuestTransport>,
  ): Promise<Connection> {
    if (this.connection?.transport.peer.isClosed) this.dropConnection(this.connection);
    if (this.connection?.target === target) return this.connection;
    if (this.joining?.target === target) return this.joining.promise;
    this.cancelJoin();
    const generation = this.generation;
    const abort = new AbortController();
    const promise = (async () => {
      const transport = await open(abort.signal);
      try {
        if (generation !== this.generation) throw Error("加入房间已取消");
        const peer = transport.peer;
        const cancelled = new Promise<never>((_, reject) => {
          if (abort.signal.aborted) reject(abort.signal.reason);
          abort.signal.addEventListener("abort", () => reject(abort.signal.reason), {
            once: true,
          });
        });
        void cancelled.catch(() => undefined);
        const [port, resourcePort] = await Promise.race([
          Promise.all([peer.ready, peer.resourcesReady]),
          cancelled,
        ]);
        if (generation !== this.generation) throw Error("加入房间已取消");
        const link = new RPCLink({ port });
        const connection: Connection = {
          target,
          transport,
          link,
          client: createORPCClient<PeerClient>(link).connection,
          resources: createORPCClient<PeerClient>(new RPCLink({ port: resourcePort })).resources,
          approved: false,
          timer: setTimeout(() => {
            if (!connection.approved) this.cancelJoin(target);
          }, APPROVAL_WAIT_MS),
        };
        this.connection = connection;
        peer.addEventListener(
          "close",
          () => {
            this.dropConnection(connection);
            if (!connection.roomId) return;
            const remote = this.remotes.get(connection.roomId);
            if (remote && this.peers.get(remote) === peer)
              this.markDisconnected(
                connection.roomId,
                remote,
                connection.disconnectReason ?? "network",
              );
          },
          { once: true },
        );
        return connection;
      } catch (error) {
        transport.close();
        throw error;
      }
    })();
    this.joining = {
      target,
      promise,
      cancel: () => abort.abort(Error("加入房间已取消")),
    };
    try {
      return await promise;
    } finally {
      if (this.joining?.promise === promise) this.joining = undefined;
    }
  }
  /** 访客先验证房主签名并核对已记住的房主公钥，再提交自己的身份签名。 */
  private async verifyHost(
    connection: Connection,
    expectedRoomId: string | undefined,
    wrongRoom: string,
    signal?: AbortSignal,
  ) {
    if (connection.host) return connection.host;
    const nonce = randomBytes(32).toString("hex");
    const proof = hostProofSchema.parse(await connection.client.hostProof({ nonce }, { signal }));
    const key = verifyHostProof(proof, nonce, connection.transport.peer.identityBinding());
    if (expectedRoomId && proof.roomId !== expectedRoomId) throw new Error(wrongRoom);
    const context = await this.context();
    const known = (await this.recentFile(context.sessionsRoot).read()).find(
      (record) => record.roomId === proof.roomId,
    );
    if (known?.hostKey && known.hostKey !== key) throw mismatch();
    connection.host = { roomId: proof.roomId, key };
    return connection.host;
  }
  /**
   * 通过给定建连方式申请加入；待审批时重复调用复用同一连接。
   * `open` 只在需要新连接时调用，并须在 `signal` 取消时释放自身资源。
   */
  async join(
    target: string,
    open: (signal: AbortSignal) => Promise<GuestTransport>,
    options: {
      signal?: AbortSignal;
      expectedRoomId?: string;
      wrongRoom: string;
      onStage?: (stage: OnlineStage) => void;
    },
  ): Promise<JoinReply> {
    const { signal } = options;
    signal?.throwIfAborted();
    const cancelled = () => this.cancelJoin(target);
    signal?.addEventListener("abort", cancelled, { once: true });
    let connection: Connection;
    try {
      connection = await this.connect(target, open);
    } finally {
      signal?.removeEventListener("abort", cancelled);
    }
    signal?.throwIfAborted();
    options.onStage?.("authenticating");
    let reply: JoinReply;
    let host: { roomId: string; key: string };
    let context: DesktopRpcContext;
    try {
      host = await this.verifyHost(connection, options.expectedRoomId, options.wrongRoom, signal);
      const challenge = challengeSchema.parse(
        await connection.client.challenge(undefined, { signal }),
      );
      if (challenge.roomId !== host.roomId) throw Error("房间身份不一致，不能加入");
      context = await this.context();
      const proof = await this.identity.prove(
        context.player,
        challenge,
        connection.transport.peer.identityBinding(),
      );
      reply = joinReplySchema.parse(await connection.client.join(proof, { signal }));
      if (reply.roomId !== host.roomId) throw Error("房间身份不一致，不能加入");
    } catch (error) {
      if (!signal?.aborted && !connection.approved) this.cancelJoin(target);
      throw error;
    }
    signal?.throwIfAborted();
    if (reply.status === "rejected") {
      this.cancelJoin(target);
      return reply;
    }
    options.onStage?.(reply.status === "approved" ? "connected" : "approval");
    if (reply.status !== "approved") return reply;
    if (existsSync(join(context.sessionsRoot, reply.roomId))) {
      this.cancelJoin(target);
      throw Error("本机已有同名存档，不能作为访客加入");
    }
    if (!connection.approved) {
      connection.approved = true;
      connection.roomId = reply.roomId;
      clearTimeout(connection.timer);
      // 已批准的连接转为远端房间，不再占用待审批位置。
      if (this.connection === connection) this.connection = undefined;
      const peer = connection.transport.peer;
      const remote: Remote = {
        link: connection.link,
        closed: false,
        controller: new AbortController(),
        fetchResource: (path, init) => fetchResource(connection.resources, path, init),
        close: () => connection.transport.close(),
      };
      this.peers.set(remote, peer);
      this.attachRemote(reply.roomId, remote);
      void connection.client
        .waitDisconnect(undefined, { signal: remote.controller.signal })
        .then((reason) => {
          connection.disconnectReason = reason;
          this.markDisconnected(reply.roomId, remote, reason);
          peer.close();
        })
        .catch(() => undefined);
      if (peer.isClosed)
        this.markDisconnected(reply.roomId, remote, connection.disconnectReason ?? "network");
    }
    await this.remember(reply.roomId, target, host.key);
    return reply;
  }
  cancelJoin(target?: string) {
    if (target && this.connection?.target !== target && this.joining?.target !== target) return;
    this.generation++;
    if (this.connection) this.dropConnection(this.connection);
    this.joining?.cancel();
    this.joining = undefined;
  }
  attachRemote(roomId: string, remote: Remote) {
    this.leave(roomId);
    this.remotes.set(roomId, remote);
    this.notify(roomId);
  }
  markDisconnected(roomId: string, remote: Remote, reason: DisconnectReason = "network") {
    if (this.remotes.get(roomId) !== remote || remote.closed) return;
    remote.closed = true;
    remote.disconnectReason = reason;
    remote.controller.abort();
    this.notify(roomId);
  }
  /** 主动离开：关闭连接即可，房主在连接关闭时释放成员槽位。 */
  leave(roomId: string) {
    const remote = this.remotes.get(roomId);
    if (!remote) return;
    remote.closed = true;
    remote.controller.abort();
    remote.close();
    this.remotes.delete(roomId);
    this.syncProgresses.delete(roomId);
    this.notify(roomId);
  }
  private async request(remote: Remote, path: string, init: RequestInit): Promise<Response> {
    let limiter = this.limiters.get(remote);
    if (!limiter) {
      limiter = new ConcurrencyLimiter(RESOURCE_CONCURRENCY);
      this.limiters.set(remote, limiter);
    }
    const release = await limiter.acquire(init.signal ?? undefined);
    try {
      const response = await remote.fetchResource(path, init);
      if (!response.body) {
        release();
        return response;
      }
      const reader = response.body.getReader();
      // 即使页面尚未开始读取，底层流也可能因超时或断线而结束。
      void reader.closed.then(release, release);
      const trackedBody = new ReadableStream<Uint8Array>(
        {
          async pull(controller) {
            const next = await reader.read();
            if (next.done) controller.close();
            else controller.enqueue(next.value);
          },
          cancel: (reason) => reader.cancel(reason),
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
  async moduleResources(roomId: string, signal?: AbortSignal) {
    const remote = this.remotes.get(roomId);
    if (!remote) throw new Error("尚未连接房间");
    const cancellation = AbortSignal.any([remote.controller.signal, ...(signal ? [signal] : [])]);
    let resources;
    try {
      resources = await this.modules.sync(
        roomId,
        (path, headers) =>
          this.request(remote, path, {
            headers: { "Accept-Encoding": "gzip", ...headers },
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
      const response = await this.request(remote, target, {
        method,
        headers: candidate ? { "If-None-Match": `"${candidate.hash}"` } : {},
        signal: AbortSignal.any([remote.controller.signal, AbortSignal.timeout(30_000)]),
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
  private recentFile(root: string) {
    return structuredFile(join(root, "recent-joined.json"), {
      validate: recentSchema.parse,
      missing: () => [],
      fileMode: 0o600,
    });
  }
  async recent() {
    const context = await this.context();
    return (await this.recentFile(context.sessionsRoot).read()).map(
      ({ hostKey: _hostKey, ...record }) => record,
    );
  }
  /** 删除最近加入记录，同时忘记该房间的房主公钥。 */
  async forgetRecent(roomId: string) {
    const context = await this.context();
    await this.recentFile(context.sessionsRoot).update((records) =>
      records.filter((record) => record.roomId !== roomId),
    );
    const remote = this.remotes.get(roomId);
    if (!remote || remote.closed) await this.modules.forgetRoom(roomId);
  }
  private async remember(roomId: string, target: string, hostKey: string) {
    const context = await this.context();
    await this.recentFile(context.sessionsRoot).update((records) => {
      const before = records.find((item) => item.roomId === roomId);
      if (before?.hostKey && before.hostKey !== hostKey) throw mismatch();
      return [
        {
          roomId,
          target,
          name: before?.name ?? "加入的冒险",
          joinedAt: new Date().toISOString(),
          hostKey,
        },
        ...records.filter((item) => item.roomId !== roomId),
      ];
    });
  }
  close() {
    this.cancelJoin();
    for (const roomId of [...this.remotes.keys()]) this.leave(roomId);
  }
}
