import { test } from "bun:test";
import { strict as assert } from "node:assert";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readdir, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MessageChannel } from "node:worker_threads";

import { ChatService, gameRouter } from "@jointarp/core/node";
import { createSession } from "@jointarp/core/node/sessions/session-store";
import type { RoomStateFrame } from "@jointarp/core/shared/room-state";
import { routeAccess } from "@jointarp/core/shared/route-access";
import { writeTestFile as writeFile } from "@jointarp/module/testing/files";
import { createORPCClient } from "@orpc/client";
import { RPCLink as PortLink } from "@orpc/client/message-port";
import { os, type RouterClient } from "@orpc/server";
import { RPCHandler as PortHandler } from "@orpc/server/message-port";
import { z } from "zod";

import { RoomStateStore } from "../../renderer/src/features/sessions/room-state-store";
import type { DesktopRpcContext } from "../desktop-rpc-context";
import { createMediaServer } from "../media-protocol";
import { OnlineError } from "../online/online-error";
import { loadLocalSessionModuleResources } from "../sessions/local-room-resources";
import { roomNotesRouter } from "../sessions/room-notes-router";
import { lanForwarder } from "./forwarder";
import { lanRouter } from "./router";
import { LanService, lanAddress } from "./service";

const procedure = os.$context<DesktopRpcContext>();
const router = {
  game: gameRouter,
  sessions: {
    notes: roomNotesRouter,
    module: {
      resources: procedure
        .meta(routeAccess("remote"))
        .input(z.object({ roomId: z.string().uuid() }))
        .handler(({ context, input }) =>
          loadLocalSessionModuleResources(context.sessionsRoot, input.roomId),
        ),
    },
  },
  config: {
    get: procedure.handler(() => {
      throw new Error("不应执行本机配置操作");
    }),
  },
};

test("完全离线：开局前入房、审批、双向聊天与订阅、私有笔记、图片、重连及关闭权限", async () => {
  const root = await mkdtemp(join(tmpdir(), "tarp-lan-"));
  const hostDir = join(root, "host");
  const sessionsRoot = join(hostDir, "sessions");
  const module = join(root, "module");
  await writeFile(
    join(module, "module.json"),
    JSON.stringify({
      name: "内网测试",
      description: "离线连接测试",
      gameStarts: [
        {
          id: "start",
          name: "出发",
          description: "同行",
          characterTypeIds: ["角色"],
          playablePaths: ["角色/甲.json", "角色/乙.json"],
          allowCreate: false,
          opening: { mode: "scripted", beats: [{ text: "冒险已经开始。" }] },
        },
      ],
    }),
  );
  await writeFile(join(module, ".types", "规则.fields.json"), "{}");
  await writeFile(join(module, "规则", "开始.md"), "一起开始冒险");
  await writeFile(join(module, "test.png"), "local image");
  await writeFile(
    join(module, ".types", "角色.fields.json"),
    JSON.stringify({ designation: "character", fields: {} }),
  );
  await writeFile(join(module, "角色", "甲.json"), JSON.stringify({ name: "甲" }));
  await writeFile(join(module, "角色", "乙.json"), JSON.stringify({ name: "乙" }));
  await writeFile(
    join(module, "maps/营地.json"),
    JSON.stringify({
      name: "营地",
      image: "test.png",
      width: 100,
      height: 100,
      grid: { type: "none", pixelsPerUnit: 1, unit: "米" },
      starts: [{ id: "入口", name: "入口", at: [50, 50] }],
    }),
  );
  const room = await createSession(sessionsRoot, module, "离线联机");
  const chat = new ChatService(sessionsRoot, { run: async () => {} }, async () => {
    throw new Error("测试禁止访问模型网络");
  });
  const hostPlayer = { id: randomUUID(), nickname: "房主" };
  const guestPlayer = { id: randomUUID(), nickname: "访客" };
  const context = { sessionsRoot, player: hostPlayer, chat, isHost: true } as DesktopRpcContext;
  const host = new LanService(hostDir, async () => context, router);
  const guestDir = join(root, "guest");
  await mkdir(join(guestDir, "sessions"), { recursive: true });
  const guest = new LanService(
    guestDir,
    async () => ({ ...context, sessionsRoot: join(guestDir, "sessions"), player: guestPlayer }),
    router,
  );
  const media = createMediaServer((source, method) => guest.media(source, method));
  let stream: AsyncIterator<unknown> | undefined;
  const controller = new AbortController();
  const ports = new MessageChannel();
  try {
    await host.host(room.id);
    // 回环地址仍经过真实 HTTP / WebSocket，不需要路由器或公网。
    const address = `127.0.0.1:${(host as unknown as { hosted: { server: { port: number } } }).hosted.server.port}`;
    const base = `http://${address}`;
    assert.equal((await fetch(`${base}/rpc`)).status, 403);
    assert.equal((await fetch(`${base}/module/manifest`)).status, 403);
    assert.equal(
      (await fetch(`${base}/join`, { method: "POST", headers: { Origin: "https://example.com" } }))
        .status,
      403,
    );
    assert.equal((await guest.join(address)).status, "pending");
    assert.equal(guest.remote(room.id), undefined);
    const request = host.status(room.id).pending[0]!;
    assert.equal(
      (
        await fetch(`${base}/module/manifest`, {
          headers: { Authorization: `Bearer ${request.id}` },
        })
      ).status,
      403,
    );
    assert.equal(request.nickname, "访客");
    await host.decide(room.id, request.id, true);
    assert.equal((await guest.join(address)).status, "approved");
    const remote = guest.remote(room.id)!;
    const direct: RouterClient<typeof router> = createORPCClient(remote.link);
    new PortHandler(router, { clientInterceptors: [lanForwarder] }).upgrade(ports.port1, {
      context: { ...context, player: guestPlayer, lan: guest },
    });
    const client: RouterClient<typeof router> = createORPCClient(
      new PortLink({ port: ports.port2 }),
    );
    assert.equal((await client.game.steering.get({ roomId: room.id })).isHost, false);
    await assert.rejects(direct.config.get(), { code: "FORBIDDEN" });
    await assert.rejects(direct.game.chat.history({ roomId: randomUUID(), limit: 10 }), {
      code: "FORBIDDEN",
    });
    // 绕过访客本机转发直接调用仅房主过程，房主入口同样拒绝。
    await assert.rejects(direct.game.chat.setSubmissionMode({ roomId: room.id, mode: "manual" }), {
      code: "FORBIDDEN",
      message: "请由房主操作",
    });
    await assert.rejects(client.game.chat.setSubmissionMode({ roomId: room.id, mode: "manual" }), {
      code: "FORBIDDEN",
    });
    const beforeOpening = (await client.game.launch.get({ roomId: room.id }))!;
    assert.notEqual(beforeOpening.room.opening, "complete");
    const earlyResources = await client.sessions.module.resources({ roomId: room.id });
    assert.equal(earlyResources.room.id, room.id);
    await assert.rejects(client.game.launch.open({ roomId: room.id }), { code: "FORBIDDEN" });
    // 玩家已经入房，房主再完成开局，原连接持续可用。
    const arrived = await chat.history({ roomId: room.id, limit: 20 }, hostPlayer, true);
    const ready = arrived.messages.find(
      (message) => message.kind === "card" && message.card.type === "ready",
    );
    assert(ready);
    await chat.confirmReady(room.id, hostPlayer, ready.id);
    await client.game.launch.confirmReady({ roomId: room.id, messageId: ready.id });
    let launch = (await chat.launchState(room.id, hostPlayer))!;
    launch = (await chat.advanceLaunch(
      {
        roomId: room.id,
        revision: launch.progress.revision,
        roomRevision: launch.room.revision,
        action: "select",
        characterId: launch.characterIds[0],
      },
      hostPlayer,
    ))!;
    launch = (await chat.advanceLaunch(
      {
        roomId: room.id,
        revision: launch.progress.revision,
        roomRevision: launch.room.revision,
        action: "confirm",
      },
      hostPlayer,
    ))!;
    if (launch.room.companionSetup?.stage === "prompt") {
      launch = (await chat.advanceLaunch(
        {
          roomId: room.id,
          revision: launch.progress.revision,
          roomRevision: launch.room.revision,
          action: "beginAdventure",
        },
        hostPlayer,
      ))!;
    }
    assert.equal(launch.room.opening, "complete");
    let guestLaunch = (await client.game.launch.get({ roomId: room.id }))!;
    assert.equal(guestLaunch.room.opening, "complete");
    const guestCharacter = guestLaunch.characterIds.find(
      (id) => id !== launch.progress.characterId,
    )!;
    guestLaunch = (await client.game.launch.advance({
      roomId: room.id,
      revision: guestLaunch.progress.revision,
      roomRevision: guestLaunch.room.revision,
      action: "select",
      characterId: guestCharacter,
    }))!;
    guestLaunch = (await client.game.launch.advance({
      roomId: room.id,
      revision: guestLaunch.progress.revision,
      roomRevision: guestLaunch.room.revision,
      action: "confirm",
    }))!;
    assert.equal(guestLaunch.progress.confirmed, true);
    assert.equal(guestLaunch.progress.characterId, guestCharacter);
    const resources = await client.sessions.module.resources({ roomId: room.id });
    const history = await client.game.chat.history({ roomId: room.id, limit: 10 });
    stream = await client.game.room.subscribe(
      {
        roomId: room.id,
        protocolVersion: 1,
        baselineVersion: resources.baseline.version,
        afterChatCursor: 0,
        afterChatStreamId: history.streamId,
      },
      { signal: controller.signal },
    );
    const first = await stream.next();
    assert.equal(first.done, false);
    const notification = first.value as { type: string; delivery: { id: string; seq: number } };
    assert.equal(notification.type, "state");
    const replica = new RoomStateStore(resources.baseline);
    replica.apply((first.value as { frame: RoomStateFrame }).frame);
    const sections = replica.getSnapshot()!.sections;
    assert.equal(sections.viewerId, guestPlayer.id);
    const [camp] = sections.map.maps;
    assert.equal(camp?.id, "营地");
    assert.deepEqual(
      new Set(camp.tokens.map((t) => t.playerId)),
      new Set([hostPlayer.id, guestPlayer.id]),
    );
    await chat.setSubmissionMode(room.id, "manual");
    const hostToken = camp.tokens.find((t) => t.playerId === hostPlayer.id)!;
    await assert.rejects(
      client.game.chat.send({
        roomId: room.id,
        clientMessageId: randomUUID(),
        text: "",
        chatOnly: false,
        movement: { map: camp.id, token: hostToken.id, waypoints: [[51, 51]] },
      }),
      /自己的角色/,
    );
    const guestToken = camp.tokens.find((t) => t.playerId === guestPlayer.id)!;
    const move = await client.game.chat.send({
      roomId: room.id,
      clientMessageId: randomUUID(),
      chatOnly: false,
      text: "",
      movement: { map: camp.id, token: guestToken.id, waypoints: [[51, 51]] },
    });
    assert.equal(move.kind, "message");
    assert.equal(move.author.kind, "player");
    assert.equal(move.author.id, guestPlayer.id);
    assert.equal(move.intent, "action");
    assert.equal(move.movement?.token, guestToken.id);
    assert.equal(resources.maps[0]?.image, "test.png");
    const terrain = await fetch(
      `${media.base}${encodeURIComponent(`room-module:${room.id}`)}?path=maps/营地.json&image=test.png`,
    );
    assert.equal(await terrain.text(), "local image");
    await client.game.room.acknowledge({
      roomId: room.id,
      subscriptionId: notification.delivery.id,
      sequence: notification.delivery.seq,
    });
    const message = await client.game.chat.send({
      roomId: room.id,
      clientMessageId: randomUUID(),
      text: "来自离线访客",
      chatOnly: true,
    });
    assert.equal(message.kind, "message");
    assert.equal(message.author.kind, "player");
    assert.equal(message.author.id, guestPlayer.id);
    assert.equal(message.intent, "chat");
    assert.deepEqual(message.mentions, []);
    const hostHistory = await chat.history({ roomId: room.id, limit: 20 }, hostPlayer, true);
    assert(hostHistory.messages.some((entry) => entry.id === message.id));
    const hostMessage = await chat.send(
      { roomId: room.id, clientMessageId: randomUUID(), text: "来自房主", chatOnly: true },
      hostPlayer,
    );
    const guestHistory = await client.game.chat.history({ roomId: room.id, limit: 20 });
    assert(guestHistory.messages.some((entry) => entry.id === hostMessage.id));
    await client.sessions.notes.save({
      roomId: room.id,
      playerId: guestPlayer.id,
      content: "访客的线索",
    });
    assert.equal(
      await client.sessions.notes.get({ roomId: room.id, playerId: guestPlayer.id }),
      "访客的线索",
    );
    await assert.rejects(client.sessions.notes.get({ roomId: room.id, playerId: hostPlayer.id }), {
      code: "FORBIDDEN",
    });
    const image = `${media.base}${encodeURIComponent(`room:${room.id}`)}?path=&image=test.png`;
    assert.equal(await (await fetch(image)).text(), "local image");
    assert.equal((await fetch(image, { method: "HEAD" })).status, 200);
    await writeFile(join(root, "outside.png"), "private");
    await symlink(join(root, "outside.png"), join(sessionsRoot, room.id, "game", "escape.png"));
    assert.equal((await fetch(image.replace("test.png", "escape.png"))).status, 404);
    assert.equal((await fetch(image.replace("test.png", "../../outside.png"))).status, 404);
    const auth = { Authorization: `Bearer ${remote.token}` };
    const hostImage = `${base}/media/${encodeURIComponent(`room:${room.id}`)}?path=&image=test.png`;
    const originalImage = await fetch(hostImage, { headers: auth });
    const etag = originalImage.headers.get("ETag");
    assert(etag);
    const conditional = await fetch(hostImage, { headers: { ...auth, "If-None-Match": etag } });
    assert.equal(conditional.status, 304);
    assert.equal((await conditional.arrayBuffer()).byteLength, 0);
    await writeFile(join(sessionsRoot, room.id, "game", "test.png"), "updated image");
    const overridden = await fetch(hostImage, { headers: { ...auth, "If-None-Match": etag } });
    assert.equal(overridden.status, 200);
    assert.equal(await overridden.text(), "updated image");
    assert.equal(await (await fetch(image)).text(), "updated image");
    assert.equal(
      (
        await fetch(
          `${base}/media/${encodeURIComponent(`room:${randomUUID()}`)}?path=&image=test.png`,
          { headers: auth },
        )
      ).status,
      403,
    );
    remote.socket?.close();
    await Bun.sleep(20);
    assert.equal((await client.game.steering.get({ roomId: room.id })).isHost, false);
    assert.equal(
      (await client.game.launch.get({ roomId: room.id }))?.progress.characterId,
      guestCharacter,
    );
    const { roomIdentity, challengeSchema } = await import("../online/identity");
    const impostor = roomIdentity(join(root, "impostor"));
    for (const player of [guestPlayer, hostPlayer]) {
      const challenge = challengeSchema.parse(await (await fetch(`${base}/challenge`)).json());
      const proof = await impostor.prove(player, challenge, "lan");
      const response = await fetch(`${base}/join`, { method: "POST", body: JSON.stringify(proof) });
      assert.equal(response.status, 403);
    }
    controller.abort();
    guest.stop(room.id);
    await Bun.sleep(30);
    assert.equal(
      (
        await fetch(`${base}/media/${encodeURIComponent(`room:${room.id}`)}?path=&image=test.png`, {
          headers: auth,
        })
      ).status,
      403,
    );
    assert.equal((await guest.join(address)).status, "approved");
    assert.equal(
      (await chat.companionSettings(room.id)).members.find((member) => member.id === guestPlayer.id)
        ?.online,
      false,
    );
    assert.equal((await guest.recent())[0]?.roomId, room.id);
    assert.equal((await guest.recent())[0]?.name, "离线联机");
    guest.stop(room.id);
    host.stop(room.id);
    assert.equal(host.status(room.id).hosting, false);
    assert.equal(guest.status(room.id).remote, false);
    const restored = new LanService(
      guestDir,
      async () => ({ ...context, sessionsRoot: join(guestDir, "sessions"), player: guestPlayer }),
      router,
    );
    try {
      await host.host(room.id);
      const reopened = `127.0.0.1:${(host as unknown as { hosted: { server: { port: number } } }).hosted.server.port}`;
      assert.equal((await restored.recent())[0]?.roomId, room.id);
      await assert.rejects(restored.join(reopened, undefined, randomUUID()), /另一个房间/);
      assert.equal((await restored.join(reopened, undefined, room.id)).status, "approved");
      assert.equal((await restored.recent()).length, 1);
      const restoredClient: RouterClient<typeof router> = createORPCClient(
        restored.remote(room.id)!.link,
      );
      assert.equal(
        (await restoredClient.game.launch.get({ roomId: room.id }))?.progress.characterId,
        guestCharacter,
      );
      assert.equal(
        await restoredClient.sessions.notes.get({ roomId: room.id, playerId: guestPlayer.id }),
        "访客的线索",
      );
      const restoredResources = await restored.moduleResources(room.id);
      assert.equal(restoredResources.baseline.version, resources.baseline.version);
      await restored.forgetRecent(room.id);
      assert.deepEqual(await restored.recent(), []);
      assert(restored.remote(room.id), "移除本机记录不应断开当前连接");
      assert.equal(
        (await restoredClient.game.launch.get({ roomId: room.id }))?.progress.characterId,
        guestCharacter,
      );
      await host.removeMember(room.id, guestPlayer.id);
      assert.equal(
        (await chat.companionSettings(room.id)).members.some(
          (member) => member.id === guestPlayer.id,
        ),
        false,
      );
      await assert.rejects(restored.moduleResources(room.id));
      restored.stop(room.id);
      assert.equal((await restored.join(reopened)).status, "pending");
      await host.decide(room.id, host.status(room.id).pending[0]!.id, false);
      assert.equal((await restored.join(reopened)).status, "rejected");
      host.stop(room.id);
      await assert.rejects(restored.moduleResources(room.id));
      await assert.rejects(
        restoredClient.game.launch.get({ roomId: room.id }, { signal: AbortSignal.timeout(1000) }),
      );
    } finally {
      restored.close();
    }
  } finally {
    controller.abort();
    ports.port1.close();
    ports.port2.close();
    if (stream) await stream.return?.().catch(() => undefined);
    host.close();
    guest.close();
    await media.close();
    await chat.close();
    await rm(root, { recursive: true, force: true });
  }
}, 20_000);

test("内网地址拒绝公网、域名、凭据、路径及非规范 IPv4", () => {
  assert.equal(lanAddress(" 192.168.1.2:9876 "), "http://192.168.1.2:9876");
  for (const address of [
    "8.8.8.8:80",
    "localhost:80",
    "127.0.0.1:0",
    "127.0.0.1:65536",
    "127.1:80",
    "0177.0.0.1:80",
    "192.168.1.2:80/path",
    "user@192.168.1.2:80",
  ])
    assert.throws(() => lanAddress(address));
});

async function createMinimalLanFixture() {
  const root = await mkdtemp(join(tmpdir(), "tarp-lan-unit-"));
  const hostDir = join(root, "host");
  const guestDir = join(root, "guest");
  const sessionsRoot = join(hostDir, "sessions");
  const modulePath = join(root, "module");
  await mkdir(join(guestDir, "sessions"), { recursive: true });
  await writeFile(
    join(modulePath, "module.json"),
    JSON.stringify({ name: "单测模组", description: "测试" }),
  );
  await writeFile(join(modulePath, ".types", "规则.fields.json"), "{}");
  await writeFile(join(modulePath, "规则", "介绍.md"), "规则正文");
  await writeFile(join(modulePath, "cover.png"), "png-bytes");
  const room = await createSession(sessionsRoot, modulePath, "单测房间");
  const chat = new ChatService(sessionsRoot, { run: async () => {} }, async () => {
    throw new Error("测试禁止访问模型网络");
  });
  const hostPlayer = { id: randomUUID(), nickname: "房主" };
  const guestPlayer = { id: randomUUID(), nickname: "访客" };
  const hostContext = { sessionsRoot, player: hostPlayer, chat, isHost: true } as DesktopRpcContext;
  const host = new LanService(hostDir, async () => hostContext, router);
  const guestContext = {
    ...hostContext,
    sessionsRoot: join(guestDir, "sessions"),
    player: guestPlayer,
  } as DesktopRpcContext;
  const guest = new LanService(guestDir, async () => guestContext, router);
  return {
    root,
    hostDir,
    guestDir,
    room,
    chat,
    hostPlayer,
    guestPlayer,
    hostContext,
    guestContext,
    host,
    guest,
    async cleanup() {
      guest.close();
      host.close();
      await chat.close();
      await rm(root, { recursive: true, force: true });
    },
  };
}

async function waitFor(predicate: () => boolean, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("等待条件超时");
    await Bun.sleep(10);
  }
}

test("LAN 房主关房与踢人触发断线原因识别，lanForwarder 返回结构化 ROOM_DISCONNECTED 错误", async () => {
  const fixture = await createMinimalLanFixture();
  const ports = new MessageChannel();
  try {
    await fixture.host.host(fixture.room.id);
    const getAddress = () =>
      `127.0.0.1:${(fixture.host as unknown as { hosted: { server: { port: number } } }).hosted.server.port}`;

    assert.equal((await fixture.guest.join(getAddress())).status, "pending");
    const pending = fixture.host.status(fixture.room.id).pending[0]!;
    await fixture.host.decide(fixture.room.id, pending.id, true);
    assert.equal((await fixture.guest.join(getAddress())).status, "approved");

    new PortHandler(router, { clientInterceptors: [lanForwarder] }).upgrade(ports.port1, {
      context: { ...fixture.guestContext, lan: fixture.guest },
    });
    const client: RouterClient<typeof router> = createORPCClient(
      new PortLink({ port: ports.port2 }),
    );
    assert.equal((await client.game.steering.get({ roomId: fixture.room.id })).isHost, false);

    // 1. 房主关闭联机 -> host_closed
    fixture.host.stop(fixture.room.id);
    await waitFor(() => fixture.guest.status(fixture.room.id).connection === "disconnected");
    assert.equal(fixture.guest.status(fixture.room.id).disconnectReason, "host_closed");
    await assert.rejects(
      client.game.steering.get({ roomId: fixture.room.id }),
      (error: unknown) => {
        assert(error && typeof error === "object" && "code" in error);
        assert.equal(error.code, "PRECONDITION_FAILED");
        assert.equal((error as { message?: string }).message, "房主已关闭联机");
        assert.deepEqual((error as { data?: unknown }).data, {
          reason: "ROOM_DISCONNECTED",
          disconnectReason: "host_closed",
        });
        return true;
      },
    );

    // 2. 重新开放并加入，随后房主移出成员 -> kicked
    await fixture.host.host(fixture.room.id);
    assert.equal((await fixture.guest.join(getAddress())).status, "approved");
    assert.equal((await client.game.steering.get({ roomId: fixture.room.id })).isHost, false);
    await fixture.host.removeMember(fixture.room.id, fixture.guestPlayer.id);
    await waitFor(() => fixture.guest.status(fixture.room.id).connection === "disconnected");
    assert.equal(fixture.guest.status(fixture.room.id).disconnectReason, "kicked");
    await assert.rejects(
      client.game.steering.get({ roomId: fixture.room.id }),
      (error: unknown) => {
        assert(error && typeof error === "object" && "code" in error);
        assert.equal(error.code, "PRECONDITION_FAILED");
        assert.equal((error as { message?: string }).message, "你已被房主移出房间");
        assert.deepEqual((error as { data?: unknown }).data, {
          reason: "ROOM_DISCONNECTED",
          disconnectReason: "kicked",
        });
        return true;
      },
    );
  } finally {
    ports.port1.close();
    ports.port2.close();
    await fixture.cleanup();
  }
});

test("LAN 成员断开连接超时后回收槽位且白名单仍可免审重连，forgetRecent 清理孤儿模组缓存", async () => {
  const fixture = await createMinimalLanFixture();
  try {
    await fixture.host.host(fixture.room.id);
    const address = `127.0.0.1:${(fixture.host as unknown as { hosted: { server: { port: number } } }).hosted.server.port}`;
    assert.equal((await fixture.guest.join(address)).status, "pending");
    await fixture.host.decide(
      fixture.room.id,
      fixture.host.status(fixture.room.id).pending[0]!.id,
      true,
    );
    assert.equal((await fixture.guest.join(address)).status, "approved");

    // 同步一次模组，写入磁盘缓存（rooms/<roomId>.json 与 blobs）
    await fixture.guest.moduleResources(fixture.room.id);
    const cacheRoomsDir = join(fixture.guestDir, "cache", "room-modules", "rooms");
    const cacheBlobsDir = join(fixture.guestDir, "cache", "room-modules", "blobs");
    assert((await readdir(cacheRoomsDir)).includes(`${fixture.room.id}.json`));
    assert((await readdir(cacheBlobsDir)).length > 0);

    // 验证 WS 建立后断开，设置 idleExpires 并可在过期后由 prune() 回收槽位
    const hosted = (
      fixture.host as unknown as {
        hosted: {
          members: Map<string, { idleExpires?: number }>;
          sockets: Set<unknown>;
        };
      }
    ).hosted;
    await waitFor(() => hosted.sockets.size === 1);
    fixture.guest.remote(fixture.room.id)!.socket?.close();
    await waitFor(() => hosted.sockets.size === 0);
    const [member] = hosted.members.values();
    assert(member && typeof member.idleExpires === "number");
    member.idleExpires = Date.now() - 1;
    fixture.host.status(fixture.room.id);
    assert.equal(hosted.members.size, 0);

    // 白名单持久化仍在，再次加入自动免审通过
    assert.equal((await fixture.guest.join(address)).status, "approved");

    // 仍在连接时 forgetRecent 不删除缓存；断开后 forgetRecent 清理孤儿缓存
    await fixture.guest.forgetRecent(fixture.room.id);
    assert((await readdir(cacheRoomsDir)).includes(`${fixture.room.id}.json`));
    fixture.guest.stop(fixture.room.id);
    await fixture.guest.forgetRecent(fixture.room.id);
    assert.deepEqual(await readdir(cacheRoomsDir), []);
    assert.deepEqual(await readdir(cacheBlobsDir), []);
  } finally {
    await fixture.cleanup();
  }
});

test("P2P 图片未读取就中断和模组清单失败都不会占住后续下载名额", async () => {
  const fixture = await createMinimalLanFixture();
  const { guest, room } = fixture;
  const streams: ReadableStreamDefaultController<Uint8Array>[] = [];
  let cancelled = 0;
  guest.attachRemote(room.id, {
    transport: "p2p",
    base: "p2p:012345",
    token: "test",
    link: {
      call: async () => {
        throw Error("测试不应调用游戏接口");
      },
    },
    controller: new AbortController(),
    closed: false,
    request: async (path) =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            streams.push(controller);
          },
          cancel() {
            cancelled++;
          },
        }),
        { status: path === "/module/manifest" ? 503 : 200 },
      ),
  });
  try {
    for (let i = 0; i < 3; i++) {
      const image = await guest.media(
        `tarp://document/room:${room.id}?path=&image=test.png`,
        "GET",
      );
      assert.equal(image?.status, 200);
    }
    for (const stream of streams) stream.error(Error("传输中断"));
    await assert.rejects(guest.moduleResources(room.id), /读取模组清单失败/);
    assert.equal(cancelled, 1);
  } finally {
    await fixture.cleanup();
  }
});

test("watchStatus 实时推送房间状态并在取消时干净退出，lanRouter 保留结构化诊断错误", async () => {
  const fixture = await createMinimalLanFixture();
  const ports = new MessageChannel();
  const controller = new AbortController();
  const testRouter = {
    lan: lanRouter,
  };
  try {
    new PortHandler(testRouter).upgrade(ports.port1, {
      context: { ...fixture.hostContext, lan: fixture.host },
    });
    const client: RouterClient<typeof testRouter> = createORPCClient(
      new PortLink({ port: ports.port2 }),
    );
    const stream = await client.lan.watchStatus(
      { roomId: fixture.room.id },
      { signal: controller.signal },
    );

    // 首次连接立刻收到初始快照
    const initial = await stream.next();
    assert.equal(initial.done, false);
    assert.equal(initial.value.hosting, false);
    assert.deepEqual(initial.value.pending, []);

    // 开房触发推送
    await fixture.host.host(fixture.room.id);
    const afterHost = await stream.next();
    assert.equal(afterHost.done, false);
    assert.equal(afterHost.value.hosting, true);

    // 新加入申请触发推送
    const address = `127.0.0.1:${(fixture.host as unknown as { hosted: { server: { port: number } } }).hosted.server.port}`;
    assert.equal((await fixture.guest.join(address)).status, "pending");
    const afterJoin = await stream.next();
    assert.equal(afterJoin.done, false);
    assert.equal(afterJoin.value.pending.length, 1);

    // 审批后触发推送
    await fixture.host.decide(fixture.room.id, afterJoin.value.pending[0]!.id, true);
    const afterDecide = await stream.next();
    assert.equal(afterDecide.done, false);
    assert.equal(afterDecide.value.pending.length, 0);

    // 取消订阅后干净释放监听器
    const listeners = (fixture.host as unknown as { listeners: Map<string, Set<() => void>> })
      .listeners;
    assert.equal(listeners.get(fixture.room.id)?.size, 1);
    controller.abort();
    await stream.return?.().catch(() => undefined);
    await waitFor(() => !listeners.has(fixture.room.id));

    // 验证 lanRouter 中间件对诊断错误附加 data: { code, detail } 且保持原 message
    const originalHost = fixture.host.online.host.bind(fixture.host.online);
    try {
      fixture.host.online.host = async () => {
        throw new OnlineError(
          "HANDSHAKE_TIMEOUT",
          "联机握手超时；P2P=failed，通道=0/2。当前仅支持直连",
        );
      };
      await assert.rejects(client.lan.onlineHost({ roomId: fixture.room.id }), (error: unknown) => {
        assert(error && typeof error === "object" && "code" in error);
        assert.equal(error.code, "PRECONDITION_FAILED");
        assert.equal(
          (error as { message?: string }).message,
          "联机握手超时；P2P=failed，通道=0/2。当前仅支持直连",
        );
        assert.deepEqual((error as { data?: unknown }).data, {
          code: "HANDSHAKE_TIMEOUT",
          detail: "联机握手超时；P2P=failed，通道=0/2。当前仅支持直连",
        });
        return true;
      });
    } finally {
      fixture.host.online.host = originalHost;
    }
  } finally {
    controller.abort();
    ports.port1.close();
    ports.port2.close();
    await fixture.cleanup();
  }
});
