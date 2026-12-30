import { afterAll, test } from "bun:test";
import { strict as assert } from "node:assert";
import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";

import { ChatService, gameRouter } from "@jointarp/core/node";
import { createSession } from "@jointarp/core/node/sessions/session-store";
import { routeAccess } from "@jointarp/core/shared/route-access";
import { writeTestFile } from "@jointarp/module/testing/files";
import { createTestModule } from "@jointarp/module/testing/test-module";
import { createORPCClient } from "@orpc/client";
import { os, type RouterClient } from "@orpc/server";
import native from "node-datachannel";
import { z } from "zod";

import type { DesktopRpcContext } from "../desktop-rpc-context";
import { LanService } from "../lan/service";
import { loadLocalSessionModuleResources } from "../sessions/local-room-resources";
import { roomNotesRouter } from "../sessions/room-notes-router";
import { Coordinator, coordinatorUrl } from "./coordinator";
import { coordinatorFixture } from "./coordinator.fixture";

const router = {
  game: gameRouter,
  sessions: {
    notes: roomNotesRouter,
    module: {
      resources: os
        .$context<DesktopRpcContext>()
        .meta(routeAccess("remote"))
        .input(z.object({ roomId: z.string().uuid() }))
        .handler(({ context, input }) =>
          loadLocalSessionModuleResources(context.sessionsRoot, input.roomId),
        ),
    },
  },
  config: { get: os.$context<DesktopRpcContext>().handler(() => "不能公开") },
};
afterAll(() => native.cleanup());

function activePeer(service: LanService, roomId: string) {
  return (service.remote(roomId) as unknown as { peer: import("./native-peer").NativePeer }).peer;
}
async function until(predicate: () => boolean, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw Error("等待条件超时");
    await Bun.sleep(10);
  }
}

test("六位码原生房间：审批与权限、模组图片、身份恢复，协调服务断开后聊天与订阅继续", async () => {
  const fixture = await createTestModule();
  const requested = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const coordinator = coordinatorFixture({
    beforeCreate: () => {
      requested.resolve();
      return release.promise;
    },
  });
  const options = {
    coordinatorUrl: coordinator.base,
    iceServers: [],
    reconnect: { delaysMs: [20, 40] },
  };
  const metadata = await Bun.file(join(fixture.modulePath, "module.json")).json();
  delete metadata.gameStarts;
  delete metadata.preludeFlow;
  await writeTestFile(join(fixture.modulePath, "module.json"), JSON.stringify(metadata));
  const image = Buffer.alloc(2 * 1024 * 1024, 123);
  await writeTestFile(join(fixture.modulePath, "transport.png"), image);
  const room = await createSession(fixture.sessions, fixture.modulePath, "原生联机验证");
  const chat = new ChatService(fixture.sessions, { run: async () => {} }, async () => {
    throw Error("禁止访问模型网络");
  });
  const hostPlayer = { id: randomUUID(), nickname: "房主" };
  const guestPlayer = { id: randomUUID(), nickname: "玩家" };
  const context = {
    sessionsRoot: fixture.sessions,
    player: hostPlayer,
    isHost: true,
    chat,
  } as DesktopRpcContext;
  const host = new LanService(fixture.root, async () => context, router, options);
  const guestDirectory = join(fixture.root, "guest");
  const guestContext = {
    ...context,
    sessionsRoot: join(guestDirectory, "sessions"),
    player: guestPlayer,
  };
  await mkdir(guestContext.sessionsRoot, { recursive: true });
  let guest = new LanService(guestDirectory, async () => guestContext, router, options);
  const controller = new AbortController();
  try {
    const opening = host.onlineHost(room.id);
    await requested.promise;
    assert.equal(host.online.progress(room.id)?.stage, "service");
    // 线上房间尚未就绪时，不能把准备中的房主误报为已开放的内网房间。
    assert.equal(host.status(room.id).hosting, false);
    assert.equal(host.status(room.id).online, null);
    release.resolve();
    const hosted = await opening;
    assert.equal(hosted.hosting, true);
    assert.equal(host.online.progress(room.id)?.stage, "connected");
    assert.equal(hosted.online?.code, "012345");
    assert.equal(hosted.online?.connected, true);
    assert.equal(hosted.online?.reconnecting, false);
    assert.deepEqual(hosted.addresses, []);
    assert.equal((await guest.online.join(coordinator.code)).status, "pending");
    assert.equal(guest.remote(room.id), undefined);
    assert.equal(guest.online.progress(coordinator.code)?.stage, "approval");
    guest.online.cancelJoin(coordinator.code);
    assert.equal(guest.online.progress(coordinator.code), null);
    for (let i = 0; i < 100 && host.status(room.id).pending.length; i++) await Bun.sleep(5);
    assert.equal(host.status(room.id).pending.length, 0);
    assert.equal((await guest.online.join(coordinator.code)).status, "pending");
    // 即使底层加密通道已建好，审批前仍不能读取游戏或资源。
    const pending = (
      guest.guest as unknown as {
        connection: { link: import("@orpc/client/message-port").RPCLink<object> };
      }
    ).connection;
    const unauthorized = createORPCClient<RouterClient<typeof router>>(pending.link);
    await assert.rejects(unauthorized.game.chat.history({ roomId: room.id, limit: 10 }), {
      code: "FORBIDDEN",
    });
    const request = host.status(room.id).pending[0]!;
    assert.equal(request.nickname, guestPlayer.nickname);
    await host.decide(room.id, request.id, true);
    // 不再次 join，审批也必须原子地绑定玩家身份。
    const { saveRoomNotes } = await import("@jointarp/core/node/sessions/session-store");
    await saveRoomNotes(fixture.sessions, room.id, hostPlayer.id, "房主私密笔记");
    await assert.rejects(
      unauthorized.sessions.notes.get({ roomId: room.id, playerId: hostPlayer.id }),
      { code: "FORBIDDEN" },
    );
    assert.equal((await unauthorized.game.steering.get({ roomId: room.id })).isHost, false);
    assert.equal((await guest.online.join(coordinator.code)).status, "approved");
    const remote = guest.remote(room.id)!;
    const client = createORPCClient<RouterClient<typeof router>>(remote.link);
    assert.equal((await client.game.steering.get({ roomId: room.id })).isHost, false);
    const intruder = new LanService(
      join(fixture.root, "intruder"),
      async () => guestContext,
      router,
      options,
    );
    try {
      await assert.rejects(intruder.online.join(coordinator.code), { code: "FORBIDDEN" });
    } finally {
      intruder.close();
    }
    await assert.rejects(client.config.get(), { code: "FORBIDDEN" });
    await assert.rejects(client.game.chat.history({ roomId: randomUUID(), limit: 10 }), {
      code: "FORBIDDEN",
    });
    await assert.rejects(client.game.chat.setSubmissionMode({ roomId: room.id, mode: "manual" }), {
      code: "FORBIDDEN",
    });
    const resources = await guest.moduleResources(room.id);
    assert.equal(resources.room.id, room.id);
    const terrain = resources.maps.find((map) => map.id === "测试场景")!;
    const terrainUrl = `tarp://document/${encodeURIComponent("room-module:" + room.id)}?${new URLSearchParams({ path: terrain.path, image: terrain.image })}`;
    assert.equal(
      await (await guest.media(terrainUrl, "GET"))?.text(),
      await Bun.file(join(fixture.modulePath, terrain.image)).text(),
    );
    const path = `/media/${encodeURIComponent(`room:${room.id}`)}?path=&image=transport.png`;
    const opened = await Promise.allSettled(
      Array.from({ length: 5 }, () => remote.fetchResource(path, {})),
    );
    assert.equal(opened.filter((result) => result.status === "fulfilled").length, 4);
    for (const result of opened)
      if (result.status === "fulfilled") await result.value.body!.cancel();
    const cancelled = await remote.fetchResource(path, {});
    await cancelled.body!.cancel();
    const response = await remote.fetchResource(path, {});
    assert(Buffer.from(await response.arrayBuffer()).equals(image));
    const notModified = await remote.fetchResource(path, {
      headers: { "If-None-Match": response.headers.get("ETag")! },
    });
    assert.equal(notModified.status, 304);
    const cached = await guest.media(
      `tarp://document/${encodeURIComponent(`room:${room.id}`)}?path=&image=transport.png`,
      "GET",
    );
    assert(Buffer.from(await cached!.arrayBuffer()).equals(image));
    await assert.rejects(remote.fetchResource("/rpc", {}), { code: "FORBIDDEN" });
    assert.equal(
      (
        await remote.fetchResource(
          `/media/${encodeURIComponent(`room:${randomUUID()}`)}?path=&image=transport.png`,
          {},
        )
      ).status,
      403,
    );
    await client.sessions.notes.save({
      roomId: room.id,
      playerId: guestPlayer.id,
      content: "原生连接笔记",
    });
    await assert.rejects(client.sessions.notes.get({ roomId: room.id, playerId: hostPlayer.id }), {
      code: "FORBIDDEN",
    });
    // 重建客户端，证明持久恢复凭证与个人笔记不依赖信令身份。
    guest.close();
    guest = new LanService(guestDirectory, async () => guestContext, router, options);
    assert.equal((await guest.online.join(coordinator.code)).status, "approved");
    assert.equal((await guest.recent())[0]?.roomId, room.id);
    const restored = createORPCClient<RouterClient<typeof router>>(guest.remote(room.id)!.link);
    assert.equal(
      await restored.sessions.notes.get({ roomId: room.id, playerId: guestPlayer.id }),
      "原生连接笔记",
    );
    // 网络断开后经协调服务重新信令并自动入房，远端对象与已创建的客户端继续可用。
    const previousRemote = guest.remote(room.id)!;
    const previousPeer = activePeer(guest, room.id);
    previousPeer.close();
    assert.equal(guest.status(room.id).connection, "reconnecting");
    await until(() => guest.status(room.id).connection === "connected");
    assert.equal(guest.remote(room.id), previousRemote);
    assert.notEqual(activePeer(guest, room.id), previousPeer);
    assert(!previousRemote.controller.signal.aborted);
    assert.equal(host.status(room.id).pending.length, 0);
    const history = await restored.game.chat.history({ roomId: room.id, limit: 10 });
    const subscription = await restored.game.room.subscribe(
      {
        roomId: room.id,
        protocolVersion: 1,
        baselineVersion: resources.baseline.version,
        afterChatCursor: 0,
        afterChatStreamId: history.streamId,
      },
      { signal: controller.signal },
    );
    const first = await subscription.next();
    assert.equal(first.done, false);
    assert.equal((await guest.media(terrainUrl, "GET"))?.status, 200);
    coordinator.disconnect();
    const message = await restored.game.chat.send({
      roomId: room.id,
      clientMessageId: randomUUID(),
      text: "协调离线后仍直连",
      chatOnly: true,
    });
    assert(
      (await chat.history({ roomId: room.id, limit: 20 }, hostPlayer, true)).messages.some(
        (item) => item.id === message.id,
      ),
    );
    assert.equal(
      (await guest.moduleResources(room.id)).baseline.version,
      resources.baseline.version,
    );
    assert(
      coordinator.signals.every(
        (signal) => !signal.includes("协调离线后仍直连") && !signal.includes("原生连接笔记"),
      ),
    );
    controller.abort();
    await subscription.return?.().catch(() => undefined);
    host.stop(room.id);
    for (let i = 0; i < 100 && guest.status(room.id).connection !== "disconnected"; i++)
      await Bun.sleep(10);
    assert.equal(guest.status(room.id).connection, "disconnected");
    await assert.rejects(host.online.host(room.id));
    assert.equal(host.status(room.id).hosting, false);
    await assert.rejects(
      restored.game.steering.get({ roomId: room.id }, { signal: AbortSignal.timeout(1000) }),
    );
  } finally {
    release.resolve();
    controller.abort();
    guest.close();
    host.close();
    await coordinator.close();
    await chat.close();
    await fixture.cleanup();
  }
}, 20_000);

test("协调地址只允许 HTTPS 或本机回环 HTTP", () => {
  assert.equal(coordinatorUrl("https://example.com"), "https://example.com");
  for (const value of [
    "http://example.com",
    "https://x:secret@example.com",
    "https://example.com/path",
    "https://example.com?token=x",
  ])
    assert.throws(() => coordinatorUrl(value));
});

test("房主回收只建立加密通道而不认证的玩家，轮询不能延长审批期限，签名不能跨连接重放", async () => {
  const { NativePeer } = await import("./native-peer");
  const { RoomHost } = await import("./room-host");
  const { roomIdentity, verifyHostProof } = await import("./identity");
  const { RPCLink } = await import("@orpc/client/message-port");
  const { useFakeTimers, useRealTimers, advanceTimersByTimeAsync } =
    await import("@jointarp/module/testing/async");
  const fixture = await createTestModule();
  async function pair() {
    let host: InstanceType<typeof NativePeer> | undefined;
    const queued: import("./native-peer").PeerSignal[] = [];
    const player = new NativePeer({
      initiator: true,
      iceServers: [],
      onSignal: (signal) => {
        if (host) host.receiveSignal(signal);
        else queued.push(signal);
      },
    });
    host = new NativePeer({
      initiator: false,
      iceServers: [],
      onSignal: (signal) => player.receiveSignal(signal),
    });
    for (const signal of queued) host.receiveSignal(signal);
    await Promise.all([host.ready, host.resourcesReady, player.ready, player.resourcesReady]);
    return { host, player };
  }
  const peers: Awaited<ReturnType<typeof pair>>[] = [];
  type Contract = RouterClient<ReturnType<import("./room-host").RoomHost["attach"]>>;
  let room: import("./room-host").RoomHost | undefined;
  try {
    const session = await createSession(fixture.sessions, fixture.modulePath, "认证期限");
    const player = { id: randomUUID(), nickname: "未审批玩家" };
    let changes = 0;
    room = await RoomHost.open({
      roomId: session.id,
      context: {
        sessionsRoot: fixture.sessions,
        player: { id: randomUUID(), nickname: "房主" },
        chat: { registerMember: async () => {} },
      } as unknown as DesktopRpcContext,
      directory: join(fixture.root, "host"),
      router,
      onChange: () => changes++,
    });
    const idle = await pair();
    peers.push(idle);
    useFakeTimers();
    room.attach(idle.host);
    await advanceTimersByTimeAsync(15_001);
    assert(idle.host.isClosed);
    useRealTimers();

    const other = await pair();
    const waiting = await pair();
    peers.push(other, waiting);
    assert.equal(waiting.host.identityBinding(), waiting.player.identityBinding());
    assert.notEqual(waiting.player.identityBinding(), other.player.identityBinding());
    useFakeTimers();
    room.attach(other.host);
    room.attach(waiting.host);
    const otherClient = createORPCClient<Contract>(new RPCLink({ port: await other.player.ready }));
    const client = createORPCClient<Contract>(new RPCLink({ port: await waiting.player.ready }));
    // 房主签名绑定本条连接：用另一条连接的绑定值验证失败，且每条连接只签一次。
    const nonce = "ab".repeat(32);
    const hostProof = await client.connection.hostProof({ nonce });
    assert.equal(hostProof.roomId, session.id);
    verifyHostProof(hostProof, nonce, waiting.player.identityBinding());
    assert.throws(
      () => verifyHostProof(hostProof, nonce, other.player.identityBinding()),
      /房主身份签名无效/,
    );
    await assert.rejects(client.connection.hostProof({ nonce }), { code: "FORBIDDEN" });
    // 玩家签名同样绑定连接：按另一条连接的绑定值签名后提交到本连接被拒。
    const identity = roomIdentity(fixture.root);
    const challenge = await client.connection.challenge();
    const replayed = await identity.prove(player, challenge, other.player.identityBinding());
    await assert.rejects(client.connection.join(replayed), { code: "FORBIDDEN" });
    const otherChallenge = await otherClient.connection.challenge();
    const crossed = await identity.prove(player, otherChallenge, waiting.player.identityBinding());
    await assert.rejects(otherClient.connection.join(crossed), { code: "FORBIDDEN" });
    assert.equal(room.members.size, 0);

    const proof = await identity.prove(player, challenge, waiting.player.identityBinding());
    assert.equal((await client.connection.join(proof)).status, "pending");
    assert.equal(changes, 1);
    await advanceTimersByTimeAsync(60_000);
    assert.equal((await client.connection.join(proof)).status, "pending");
    await advanceTimersByTimeAsync(60_001);
    assert(waiting.host.isClosed);
    assert.equal(room.members.size, 0);
    useRealTimers();

    // 已批准身份在旧连接尚未关闭时重连：新连接替换旧连接，旧连接关闭不撤销新连接授权。
    const approved = { id: randomUUID(), nickname: "重连玩家" };
    const signIn = async (connection: Awaited<ReturnType<typeof pair>>) => {
      room!.attach(connection.host);
      const link = new RPCLink({ port: await connection.player.ready });
      const contract = createORPCClient<Contract>(link);
      const proof = await identity.prove(
        approved,
        await contract.connection.challenge(),
        connection.player.identityBinding(),
      );
      return {
        reply: await contract.connection.join(proof),
        game: createORPCClient<RouterClient<typeof router>>(link),
      };
    };
    const before = await pair();
    const after = await pair();
    peers.push(before, after);
    assert.equal((await signIn(before)).reply.status, "pending");
    await room.decide(room.pending()[0]!.id, true);
    const replaced = await signIn(after);
    assert.equal(replaced.reply.status, "approved");
    for (let i = 0; i < 100 && !before.host.isClosed; i++) await Bun.sleep(5);
    assert(before.host.isClosed);
    await Bun.sleep(20);
    assert.equal(room.members.size, 1);
    assert.equal(
      (await replaced.game.sessions.module.resources({ roomId: session.id })).room.id,
      session.id,
    );
  } finally {
    useRealTimers();
    room?.stop();
    for (const peer of peers) {
      peer.host.close();
      peer.player.close();
    }
    await fixture.cleanup();
  }
}, 10_000);

test("旧服务欢迎消息或 ICE 请求失败时给出具体错误，不冒充打洞失败", async () => {
  for (const [options, message] of [
    [{ omitApproval: true }, "协调服务协议不匹配"],
    [{ iceStatus: 503 }, "协调服务请求失败（503）"],
  ] as const) {
    const fixture = coordinatorFixture(options);
    try {
      await assert.rejects(
        Coordinator.create({ base: fixture.base, onPeer: () => {} }),
        (error: unknown) => error instanceof Error && error.message.includes(message),
      );
    } finally {
      await fixture.close();
    }
  }
});

test("P2P 并发超过 4 张图全部 200 成功、三种断线原因准确传递、host 取消与互斥对称", async () => {
  const fixture = await createTestModule();
  const firstRequested = Promise.withResolvers<void>();
  const firstRelease = Promise.withResolvers<void>();
  let createCalls = 0;
  const coordinator = coordinatorFixture({
    beforeCreate: async () => {
      createCalls++;
      if (createCalls === 1) {
        firstRequested.resolve();
        await firstRelease.promise;
      }
    },
  });
  const options = {
    coordinatorUrl: coordinator.base,
    iceServers: [],
    reconnect: { delaysMs: [20, 40] },
  };
  const metadata = await Bun.file(join(fixture.modulePath, "module.json")).json();
  delete metadata.gameStarts;
  delete metadata.preludeFlow;
  await writeTestFile(join(fixture.modulePath, "module.json"), JSON.stringify(metadata));
  const images = Array.from({ length: 8 }, (_, index) => Buffer.alloc(32 * 1024, (index + 1) * 17));
  for (let i = 0; i < images.length; i++) {
    await writeTestFile(join(fixture.modulePath, `img-${i}.png`), images[i]!);
  }
  const room = await createSession(fixture.sessions, fixture.modulePath, "P2P 稳定性验证");
  const chat = new ChatService(fixture.sessions, { run: async () => {} }, async () => {
    throw Error("禁止访问模型网络");
  });
  const hostPlayer = { id: randomUUID(), nickname: "房主" };
  const guestPlayer = { id: randomUUID(), nickname: "玩家" };
  const hostContext = {
    sessionsRoot: fixture.sessions,
    player: hostPlayer,
    isHost: true,
    chat,
  } as DesktopRpcContext;
  const host = new LanService(fixture.root, async () => hostContext, router, options);
  const guestDir = join(fixture.root, "guest");
  const guestContext = {
    ...hostContext,
    sessionsRoot: join(guestDir, "sessions"),
    player: guestPlayer,
  };
  await mkdir(guestContext.sessionsRoot, { recursive: true });
  const guest = new LanService(guestDir, async () => guestContext, router, options);
  const waitUntil = async (predicate: () => boolean, timeoutMs = 2000) => {
    const deadline = Date.now() + timeoutMs;
    while (!predicate()) {
      if (Date.now() > deadline) throw Error("等待条件超时");
      await Bun.sleep(10);
    }
  };
  try {
    // 1. 内网与互联网互斥对称
    await host.host(room.id);
    await assert.rejects(host.onlineHost(room.id), /请先停止内网联机，再开放互联网房间/);
    host.stop(room.id);

    // 2. host() 在 Coordinator.create 期间被 stop() 取消不残留僵尸 Hosted
    const cancelledHost = host.online.host(room.id);
    await firstRequested.promise;
    // 重复开放不能覆盖第一个请求的取消目标，也不能再申请一个房间码。
    await assert.rejects(host.online.host(randomUUID()), /请先停止另一个房间的联机/);
    await assert.rejects(host.online.host(room.id), /正在开放互联网房间/);
    assert.equal(createCalls, 1);
    // cancelJoin() 不得误取消正在进行的 host()
    host.online.cancelJoin();
    assert.equal(host.online.progress(room.id)?.stage, "service");
    host.online.stop(room.id);
    firstRelease.resolve();
    await assert.rejects(cancelledHost, /开放房间已取消/);
    // 无僵尸 Hosted：可直接开放内网或互联网房间
    await host.host(room.id);
    host.stop(room.id);

    // 3. cancelJoin() 与进行中的 host() 并发时，host() 正常成功，且反向互斥正确
    const opening = host.online.host(room.id);
    host.online.cancelJoin();
    await opening;
    await assert.rejects(host.host(room.id), /请先停止互联网联机，再开放内网房间/);

    // 4. 访客审批入房后并发请求 8 张未缓存图片，全部 200 且内容一致
    assert.equal((await guest.online.join(coordinator.code)).status, "pending");
    await host.decide(room.id, host.status(room.id).pending[0]!.id, true);
    assert.equal((await guest.online.join(coordinator.code)).status, "approved");

    const results = await Promise.all(
      images.map(async (_, index) => {
        const response = await guest.media(
          `tarp://document/${encodeURIComponent(`room:${room.id}`)}?path=&image=img-${index}.png`,
          "GET",
        );
        assert(response);
        const bytes = Buffer.from(await response.arrayBuffer());
        return { status: response.status, bytes };
      }),
    );
    for (let i = 0; i < results.length; i++) {
      assert.equal(results[i]!.status, 200);
      assert(results[i]!.bytes.equals(images[i]!));
    }

    // 5. 断线原因一：被房主踢出 -> kicked
    await host.removeMember(room.id, guestPlayer.id);
    await waitUntil(() => guest.status(room.id).connection === "disconnected");
    assert.equal(guest.status(room.id).disconnectReason, "kicked");

    // 6. 重新入房，断线原因二：网络断开后房间码已失效（协调服务返回 404）-> 停止重连，network
    assert.equal((await guest.online.join(coordinator.code)).status, "pending");
    await host.decide(room.id, host.status(room.id).pending[0]!.id, true);
    assert.equal((await guest.online.join(coordinator.code)).status, "approved");
    coordinator.expireCode(true);
    activePeer(guest, room.id).close();
    assert.equal(guest.status(room.id).connection, "reconnecting");
    await waitUntil(() => guest.status(room.id).connection === "disconnected");
    assert.equal(guest.status(room.id).disconnectReason, "network");
    coordinator.expireCode(false);

    // 7. 重新入房，验证 Coordinator 掉线进入重连态触发 subscribe 通知、保留房间码，恢复后清除重连态，且房主关闭 -> host_closed
    assert.equal((await guest.online.join(coordinator.code)).status, "approved");
    let notified = 0;
    const unsubscribe = host.subscribe(room.id, () => {
      notified++;
    });
    try {
      coordinator.disconnect();
      await waitUntil(() => host.status(room.id).online?.connected === false);
      assert(notified > 0);
      assert.equal(host.status(room.id).online?.reconnecting, true);
      assert.equal(host.status(room.id).online?.code, coordinator.code);
      coordinator.restore();
      await waitUntil(() => host.status(room.id).online?.connected === true, 5000);
      assert.equal(host.status(room.id).online?.reconnecting, false);
      assert.equal(host.status(room.id).online?.code, coordinator.code);
      assert.equal(host.status(room.id).online?.error, null);
    } finally {
      unsubscribe();
    }

    host.stop(room.id);
    await waitUntil(() => guest.status(room.id).connection === "disconnected");
    assert.equal(guest.status(room.id).disconnectReason, "host_closed");
  } finally {
    firstRelease.resolve();
    guest.close();
    host.close();
    await coordinator.close();
    await chat.close();
    await fixture.cleanup();
  }
}, 20_000);

test("Coordinator 重连态 reconnecting 与 onStateChange 在断连、恢复、终态间准确切换", async () => {
  const fixture = coordinatorFixture();
  let coordinator: Coordinator | undefined;
  const snapshots: Array<{ online: boolean; reconnecting: boolean }> = [];
  const waitUntil = async (predicate: () => boolean, timeoutMs = 2000) => {
    const deadline = Date.now() + timeoutMs;
    while (!predicate()) {
      if (Date.now() > deadline) throw Error("等待条件超时");
      await Bun.sleep(10);
    }
  };
  try {
    coordinator = await Coordinator.create({
      base: fixture.base,
      onPeer: () => {},
      iceServers: [],
      timing: { reconnectBackoffMs: [25, 40], reconnectWindowMs: 500 },
      onStateChange: () => {
        if (coordinator)
          snapshots.push({ online: coordinator.online, reconnecting: coordinator.reconnecting });
      },
    });
    assert.equal(coordinator.online, true);
    assert.equal(coordinator.reconnecting, false);

    fixture.disconnect();
    await waitUntil(() => !coordinator!.online);
    assert.equal(coordinator.reconnecting, true);

    fixture.restore();
    await waitUntil(() => coordinator!.online);
    assert.equal(coordinator.reconnecting, false);

    // 终态断开（404）后不再处于重连中
    fixture.dropHost(404);
    await waitUntil(() => !coordinator!.online && !coordinator!.reconnecting);
    assert.equal(coordinator.reconnecting, false);
    assert(coordinator.error?.includes("404"));
    assert(snapshots.some((item) => !item.online && item.reconnecting));
    assert(snapshots.some((item) => item.online && !item.reconnecting));
    assert(snapshots.some((item) => !item.online && !item.reconnecting));
  } finally {
    coordinator?.close();
    await fixture.close();
  }
}, 10_000);
