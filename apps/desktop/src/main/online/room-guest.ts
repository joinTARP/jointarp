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
  ReconnectStatus,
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
/** 断线后按 1、2、4、8、15 秒退避重建连接，5 分钟仍未恢复即标记断线。 */
const RECONNECT_DELAYS_MS = [1_000, 2_000, 4_000, 8_000, 15_000];
const RECONNECT_LIMIT_MS = 5 * 60_000;
/** 单次重建覆盖信令、30 秒加密握手与双向认证。 */
const RECONNECT_ATTEMPT_MS = 45_000;

export type ReconnectTiming = { delaysMs?: number[]; limitMs?: number; attemptMs?: number };

type PeerClient = RouterClient<ReturnType<RoomHost["attach"]>>;

/** 访客侧的远端房间；内网与互联网建连后都产出同一种对象，自动重连时对象不变、底层连接被替换。 */
export type Remote = {
  link: Pick<RPCLink<object>, "call">;
  fetchResource: (path: string, init: RequestInit) => Promise<Response>;
  closed: boolean;
  disconnectReason?: DisconnectReason;
  /** 正在自动重连；期间房间请求返回 `ROOM_RECONNECTING`。 */
  reconnecting?: ReconnectStatus | null;
  controller: AbortController;
  close: () => void;
};

/** 建连方式产出的加密连接；`close` 释放该方式额外持有的资源（如协调连接）。 */
export type GuestTransport = { peer: NativePeer; close: () => void };
type Open = (signal: AbortSignal) => Promise<GuestTransport>;

/** 自动重连复用的建连方式；`terminal` 判定建连错误不再重试，例如房间码已失效。 */
type Dialer = {
  target: string;
  open: Open;
  wrongRoom: string;
  terminal?: (error: unknown) => boolean;
};

type Connection = {
  target: string;
  transport: GuestTransport;
  link: RPCLink<object>;
  client: PeerClient["connection"];
  resources: PeerClient["resources"];
  approved: boolean;
  host?: { roomId: string; key: string };
  timer?: ReturnType<typeof setTimeout>;
};

type ReconnectRun = {
  abort: AbortController;
  attempt: number;
  timer?: ReturnType<typeof setTimeout>;
  deadline: ReturnType<typeof setTimeout>;
};

/** 已批准的远端房间：稳定的调用入口包住可替换的加密连接。 */
class GuestRemote implements Remote {
  closed = false;
  disconnectReason?: DisconnectReason;
  reconnecting: ReconnectStatus | null = null;
  readonly controller = new AbortController();
  readonly link: Pick<RPCLink<object>, "call">;
  run?: ReconnectRun;
  binding?: AbortController;
  constructor(
    public connection: Connection,
    readonly dialer: Dialer,
    private readonly release: (remote: GuestRemote) => void,
  ) {
    this.link = { call: (path, input, options) => this.connection.link.call(path, input, options) };
  }
  get peer() {
    return this.connection.transport.peer;
  }
  fetchResource = (path: string, init: RequestInit) =>
    fetchResource(this.connection.resources, path, init);
  close = () => this.release(this);
}

/** 房主身份、房间归属等无法靠重试恢复的入房失败。 */
class JoinRefusedError extends Error {}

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

function cancellation(signal: AbortSignal) {
  const cancelled = new Promise<never>((_, reject) => {
    if (signal.aborted) reject(signal.reason);
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  });
  void cancelled.catch(() => undefined);
  return cancelled;
}

/** 访客侧：建连后的双向认证、远端房间表、自动重连、模组同步、图片代理与最近加入记录。 */
export class RoomGuest {
  private readonly remotes = new Map<string, Remote>();
  private readonly syncProgresses = new Map<string, ModuleSyncProgress>();
  private readonly limiters = new WeakMap<Remote, ConcurrencyLimiter>();
  private readonly identity;
  private readonly modules: ModuleCache;
  private readonly timing: Required<ReconnectTiming>;
  private connection?: Connection;
  private joining?: { target: string; promise: Promise<Connection>; cancel: () => void };
  private generation = 0;
  constructor(
    directory: string,
    private readonly context: () => Promise<DesktopRpcContext>,
    private readonly notify: (roomId: string) => void,
    timing?: ReconnectTiming,
  ) {
    this.identity = roomIdentity(directory);
    this.modules = new ModuleCache(join(directory, "cache", "room-modules"));
    this.timing = {
      delaysMs: timing?.delaysMs ?? RECONNECT_DELAYS_MS,
      limitMs: timing?.limitMs ?? RECONNECT_LIMIT_MS,
      attemptMs: timing?.attemptMs ?? RECONNECT_ATTEMPT_MS,
    };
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
  /** 等待加密连接的两条数据通道打开，接上入房与资源客户端。 */
  private async establish(
    target: string,
    transport: GuestTransport,
    signal: AbortSignal,
  ): Promise<Connection> {
    const peer = transport.peer;
    const [port, resourcePort] = await Promise.race([
      Promise.all([peer.ready, peer.resourcesReady]),
      cancellation(signal),
    ]);
    const link = new RPCLink({ port });
    return {
      target,
      transport,
      link,
      client: createORPCClient<PeerClient>(link).connection,
      resources: createORPCClient<PeerClient>(new RPCLink({ port: resourcePort })).resources,
      approved: false,
    };
  }
  /** 同一目标的轮询复用待审批连接；换目标时取消原申请。 */
  private async connect(target: string, open: Open): Promise<Connection> {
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
        const connection: Connection = await this.establish(target, transport, abort.signal);
        if (generation !== this.generation) throw Error("加入房间已取消");
        connection.timer = setTimeout(() => {
          if (!connection.approved) this.cancelJoin(target);
        }, APPROVAL_WAIT_MS);
        this.connection = connection;
        // 获批后的断线由远端房间处理，这里只回收待审批连接。
        transport.peer.addEventListener("close", () => this.dropConnection(connection), {
          once: true,
        });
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
    if (expectedRoomId && proof.roomId !== expectedRoomId) throw new JoinRefusedError(wrongRoom);
    const context = await this.context();
    const known = (await this.recentFile(context.sessionsRoot).read()).find(
      (record) => record.roomId === proof.roomId,
    );
    if (known?.hostKey && known.hostKey !== key) throw mismatch();
    connection.host = { roomId: proof.roomId, key };
    return connection.host;
  }
  /** 双向认证并提交入房申请；首次加入与自动重连共用。 */
  private async authenticate(
    connection: Connection,
    expectedRoomId: string | undefined,
    wrongRoom: string,
    signal?: AbortSignal,
  ) {
    const host = await this.verifyHost(connection, expectedRoomId, wrongRoom, signal);
    const challenge = challengeSchema.parse(
      await connection.client.challenge(undefined, { signal }),
    );
    if (challenge.roomId !== host.roomId) throw new JoinRefusedError("房间身份不一致，不能加入");
    const context = await this.context();
    const proof = await this.identity.prove(
      context.player,
      challenge,
      connection.transport.peer.identityBinding(),
    );
    const reply = joinReplySchema.parse(await connection.client.join(proof, { signal }));
    if (reply.roomId !== host.roomId) throw new JoinRefusedError("房间身份不一致，不能加入");
    return { reply, host, context };
  }
  /**
   * 通过给定建连方式申请加入；待审批时重复调用复用同一连接。
   * `open` 只在需要新连接时调用，并须在 `signal` 取消时释放自身资源；获批后断线时用同一方式自动重连。
   */
  async join(
    target: string,
    open: Open,
    options: {
      signal?: AbortSignal;
      expectedRoomId?: string;
      wrongRoom: string;
      terminal?: (error: unknown) => boolean;
      onStage?: (stage: OnlineStage) => void;
      /** 待审批时在同一连接上等待房主决定，而不是立即返回 `pending`。 */
      awaitDecision?: boolean;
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
    let result: Awaited<ReturnType<RoomGuest["authenticate"]>>;
    try {
      result = await this.authenticate(
        connection,
        options.expectedRoomId,
        options.wrongRoom,
        signal,
      );
    } catch (error) {
      if (!signal?.aborted && !connection.approved) this.cancelJoin(target);
      throw error;
    }
    const { host, context } = result;
    let reply = result.reply;
    if (reply.status === "pending" && options.awaitDecision) {
      options.onStage?.("approval");
      try {
        reply = await this.awaitDecision(connection, host.roomId, signal);
      } catch (error) {
        if (!signal?.aborted && !connection.approved) this.cancelJoin(target);
        throw error;
      }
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
      clearTimeout(connection.timer);
      connection.timer = undefined;
      // 已批准的连接转为远端房间，不再占用待审批位置。
      if (this.connection === connection) this.connection = undefined;
      const remote = new GuestRemote(
        connection,
        { target, open, wrongRoom: options.wrongRoom, terminal: options.terminal },
        (closing) => {
          this.stopReconnect(closing);
          closing.binding?.abort();
          closing.connection.transport.close();
        },
      );
      this.attachRemote(reply.roomId, remote);
      this.bind(reply.roomId, remote, connection);
    }
    await this.remember(reply.roomId, target, host.key);
    return reply;
  }
  private async awaitDecision(connection: Connection, roomId: string, signal?: AbortSignal) {
    let reply: JoinReply;
    try {
      reply = joinReplySchema.parse(await connection.client.waitDecision(undefined, { signal }));
    } catch (error) {
      if (!signal?.aborted && connection.transport.peer.isClosed)
        throw Error("加入申请已过期或连接已断开，请重新申请");
      throw error;
    }
    if (reply.roomId !== roomId) throw new JoinRefusedError("房间身份不一致，不能加入");
    return reply;
  }
  /** 接上当前连接的断线通知：房主告知原因则终止，否则按网络断开自动重连。 */
  private bind(roomId: string, remote: GuestRemote, connection: Connection) {
    remote.binding?.abort();
    const binding = new AbortController();
    remote.binding = binding;
    const peer = connection.transport.peer;
    void connection.client
      .waitDisconnect(undefined, { signal: binding.signal })
      .then((reason) => {
        if (remote.connection !== connection) return;
        this.markDisconnected(roomId, remote, reason);
        peer.close();
      })
      .catch(() => undefined);
    const lost = () => {
      if (remote.connection === connection && this.remotes.get(roomId) === remote)
        this.reconnect(roomId, remote);
    };
    peer.addEventListener("close", lost, { once: true });
    if (peer.isClosed) lost();
  }
  private reconnect(roomId: string, remote: GuestRemote) {
    if (remote.closed || remote.run) return;
    const { limitMs } = this.timing;
    const run: ReconnectRun = {
      abort: new AbortController(),
      attempt: 0,
      deadline: setTimeout(() => {
        if (remote.run === run) this.markDisconnected(roomId, remote, "network");
      }, limitMs),
    };
    remote.run = run;
    remote.reconnecting = { attempt: 0, nextAttemptAt: null, giveUpAt: Date.now() + limitMs };
    this.schedule(roomId, remote, run);
  }
  private schedule(roomId: string, remote: GuestRemote, run: ReconnectRun) {
    const delays = this.timing.delaysMs;
    const delay = delays[Math.min(run.attempt, delays.length - 1)] ?? 15_000;
    run.timer = setTimeout(() => void this.attempt(roomId, remote, run), delay);
    remote.reconnecting = { ...remote.reconnecting!, nextAttemptAt: Date.now() + delay };
    this.notify(roomId);
  }
  private async attempt(roomId: string, remote: GuestRemote, run: ReconnectRun) {
    run.timer = undefined;
    if (remote.run !== run) return;
    run.attempt++;
    remote.reconnecting = { ...remote.reconnecting!, attempt: run.attempt, nextAttemptAt: null };
    this.notify(roomId);
    const attempt = new AbortController();
    const abort = () => attempt.abort(run.abort.signal.reason);
    run.abort.signal.addEventListener("abort", abort, { once: true });
    const timeout = setTimeout(() => attempt.abort(Error("重新连接超时")), this.timing.attemptMs);
    try {
      const connection = await this.redial(roomId, remote.dialer, attempt.signal);
      if (remote.run !== run) {
        connection.transport.close();
        return;
      }
      this.stopReconnect(remote);
      const previous = remote.connection;
      remote.connection = connection;
      previous.transport.close();
      this.bind(roomId, remote, connection);
      this.notify(roomId);
    } catch (error) {
      if (remote.run !== run) return;
      if (this.terminal(error, remote.dialer)) this.markDisconnected(roomId, remote, "network");
      else this.schedule(roomId, remote, run);
    } finally {
      clearTimeout(timeout);
      run.abort.signal.removeEventListener("abort", abort);
    }
  }
  /** 用记住的目标重新信令、校验房主身份并入房；白名单身份由房主自动批准。 */
  private async redial(roomId: string, dialer: Dialer, signal: AbortSignal) {
    const transport = await dialer.open(signal);
    try {
      const connection = await this.establish(dialer.target, transport, signal);
      const { reply } = await Promise.race([
        this.authenticate(connection, roomId, dialer.wrongRoom, signal),
        cancellation(signal),
      ]);
      // 待审批说明房主已清除白名单，与拒绝一样不再自动重试。
      if (reply.status !== "approved") throw new JoinRefusedError("房主未自动批准重新连接");
      connection.approved = true;
      return connection;
    } catch (error) {
      transport.close();
      throw error;
    }
  }
  private terminal(error: unknown, dialer: Dialer) {
    if (error instanceof JoinRefusedError) return true;
    if (error instanceof OnlineError && error.code === "HOST_IDENTITY_MISMATCH") return true;
    // 房主无法验证玩家身份（如身份被替换）时重试也无法通过。
    if (error && typeof error === "object" && "code" in error && error.code === "FORBIDDEN")
      return true;
    return dialer.terminal?.(error) === true;
  }
  private stopReconnect(remote: GuestRemote) {
    const run = remote.run;
    if (!run) return;
    remote.run = undefined;
    remote.reconnecting = null;
    clearTimeout(run.timer);
    clearTimeout(run.deadline);
    run.abort.abort(Error("已停止重新连接"));
  }
  /** 跳过当前退避间隔立即尝试；已有尝试进行中时不重复发起。 */
  retryReconnect(roomId: string) {
    const remote = this.remotes.get(roomId);
    if (!(remote instanceof GuestRemote) || !remote.run || remote.run.timer === undefined) return;
    clearTimeout(remote.run.timer);
    void this.attempt(roomId, remote, remote.run);
  }
  /** 放弃自动重连，进入断线提示。 */
  cancelReconnect(roomId: string) {
    const remote = this.remotes.get(roomId);
    if (remote instanceof GuestRemote && remote.run)
      this.markDisconnected(roomId, remote, "network");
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
    if (remote instanceof GuestRemote) {
      this.stopReconnect(remote);
      remote.binding?.abort();
    }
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
    // 重连期间旧连接已失效，直接告知图片暂不可用，界面稍后重新读取。
    if (remote.reconnecting) return new Response(null, { status: 503 });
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
  /** 删除最近加入记录，同时忘记该房间的房主公钥；进行中的自动重连随之取消。 */
  async forgetRecent(roomId: string) {
    this.cancelReconnect(roomId);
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
