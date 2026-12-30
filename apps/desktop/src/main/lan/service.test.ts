import { afterAll, test } from "bun:test";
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
import {
  advanceTimersByTimeAsync,
  useFakeTimers,
  useRealTimers,
} from "@jointarp/module/testing/async";
import { writeTestFile as writeFile } from "@jointarp/module/testing/files";
import { createORPCClient } from "@orpc/client";
import { RPCLink as PortLink } from "@orpc/client/message-port";
import { os, type RouterClient } from "@orpc/server";
import { RPCHandler as PortHandler } from "@orpc/server/message-port";
import native from "node-datachannel";
import { z } from "zod";

import { RoomStateStore } from "../../renderer/src/features/sessions/room-state-store";
import type { DesktopRpcContext } from "../desktop-rpc-context";
import { createMediaServer } from "../media-protocol";
import { OnlineError } from "../online/online-error";
import { memberProofs, type RoomHost } from "../online/room-host";
import { loadLocalSessionModuleResources } from "../sessions/local-room-resources";
import { roomNotesRouter } from "../sessions/room-notes-router";
import { lanForwarder } from "./forwarder";
import { lanRouter } from "./router";
import { LanService } from "./service";
import { lanAddress, LanSignalServer } from "./signal-server";

afterAll(() => native.cleanup());

/** 内网房主信令入口的回环地址；访客仍经过真实 HTTP 信令与原生加密数据通道。 */
function lanTarget(service: LanService) {
  const hosted = (service as unknown as { hosted: { server: LanSignalServer } }).hosted;
  return `127.0.0.1:${hosted.server.port}`;
}
function guestPeer(service: LanService, roomId: string) {
  return (service.remote(roomId) as unknown as { peer: import("../online/native-peer").NativePeer })
    .peer;
}
function hostRoom(service: LanService) {
  return (service as unknown as { hosted: { room: RoomHost; server: LanSignalServer } }).hosted;
}

const procedure = os.$context<DesktopRpcContext>();
const router = {
  game: gameRouter,
  sessions: {
    notes: roomNotesRouter,
    module: {
      // 与桌面路由一致：完整资源仅本机，访客本机经转发层改走本地模组同步。
      resources: procedure
        .meta(routeAccess("local"))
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

test("完全离线：内网加密通道入房、审批、双向聊天与订阅、私有笔记、图片、身份冒用及关闭权限", async () => {
  const root = await mkdtemp(join(tmpdir(), "tarp-lan-"));
  const hostDir = join(root, "host");
  const sessionsRoot = join(hostDir, "sessions");
  const module = join(root, "module");
  await writeFile(
    join(module, "module.json"),
    JSON.stringify({
      name: "内网测试",
      description: "离线连接测试",
      hostPrompt: "HOST_PROMPT_SECRET",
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
  await writeFile(
    join(module, ".types", "主持.fields.json"),
    JSON.stringify({ displayWhen: "false", fields: {} }),
  );
  await writeFile(join(module, "主持", "幕后.md"), "HOST_DOCUMENT_SECRET");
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
      doors: [{ id: "SECRET_DOOR_ID", from: [90, 0], to: [90, 10], secret: true }],
      regions: [
        {
          id: "暗室",
          points: [
            [80, 0],
            [100, 0],
            [100, 20],
          ],
          secret: true,
          note: "SECRET_REGION_NOTE",
        },
      ],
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
    // 回环地址仍经过真实 HTTP 信令与原生数据通道，不需要路由器或公网。
    const address = lanTarget(host);
    const base = `http://${address}`;
    // 明文 HTTP 只剩信令入口，游戏、模组与图片都不再暴露为 HTTP 端点。
    for (const path of ["/rpc", "/challenge", "/module/manifest", `/media/room:${room.id}`])
      assert.equal((await fetch(`${base}${path}`)).status, 404);
    assert.equal((await guest.join(address)).status, "pending");
    assert.equal(guest.remote(room.id), undefined);
    const request = host.status(room.id).pending[0]!;
    assert.equal(request.nickname, "访客");
    await host.decide(room.id, request.id, true);
    assert.equal((await guest.join(address)).status, "approved");
    const remote = guest.remote(room.id)!;
    // 内网同样走 DTLS 数据通道，只使用本机候选。
    assert.equal(guestPeer(guest, room.id).selectedCandidatePair()?.local.type, "host");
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
    // 完整资源仅房主本机可读；访客本机的同名调用由转发层改走本地模组同步。
    await assert.rejects(direct.sessions.module.resources({ roomId: room.id }), {
      code: "FORBIDDEN",
    });
    const earlyResources = await client.sessions.module.resources({ roomId: room.id });
    assert.equal(earlyResources.room.id, room.id);
    assert(
      !Object.values(earlyResources.baseline.entities).some(
        (entity) => entity.document.docType === "主持",
      ),
    );
    assert(
      Object.values(earlyResources.baseline.entities).some(
        (entity) => entity.document.docType === "规则",
      ),
    );
    // 访客缓存只有图片与访客资源：模组原文件、地图源文件与主持资料都不落盘。
    const cached = join(guestDir, "cache", "room-modules");
    const manifest = await Bun.file(join(cached, "rooms", `${room.id}.json`)).json();
    assert.deepEqual(
      manifest.files.map((file: { path: string }) => file.path),
      ["test.png"],
    );
    for (const blob of await readdir(join(cached, "blobs"))) {
      const text = await Bun.file(join(cached, "blobs", blob)).text();
      for (const secret of [
        "HOST_PROMPT_SECRET",
        "HOST_DOCUMENT_SECRET",
        "SECRET_DOOR_ID",
        "SECRET_REGION_NOTE",
      ])
        assert(!text.includes(secret), `访客缓存不应包含 ${secret}`);
    }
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
    const hostImage = `/media/${encodeURIComponent(`room:${room.id}`)}?path=&image=test.png`;
    const originalImage = await remote.fetchResource(hostImage, {});
    const etag = originalImage.headers.get("ETag");
    assert(etag);
    await originalImage.body?.cancel();
    const conditional = await remote.fetchResource(hostImage, {
      headers: { "If-None-Match": etag },
    });
    assert.equal(conditional.status, 304);
    assert.equal((await conditional.arrayBuffer()).byteLength, 0);
    await writeFile(join(sessionsRoot, room.id, "game", "test.png"), "updated image");
    const overridden = await remote.fetchResource(hostImage, {
      headers: { "If-None-Match": etag },
    });
    assert.equal(overridden.status, 200);
    assert.equal(await overridden.text(), "updated image");
    assert.equal(await (await fetch(image)).text(), "updated image");
    assert.equal(
      (
        await remote.fetchResource(
          `/media/${encodeURIComponent(`room:${randomUUID()}`)}?path=&image=test.png`,
          {},
        )
      ).status,
      403,
    );
    // 同一玩家 ID 换用另一把身份密钥，或冒充房主本人，均不能入房。
    for (const player of [guestPlayer, hostPlayer]) {
      const impostorDir = join(root, `impostor-${player.nickname}`);
      await mkdir(join(impostorDir, "sessions"), { recursive: true });
      const impostor = new LanService(
        impostorDir,
        async () => ({ ...context, sessionsRoot: join(impostorDir, "sessions"), player }),
        router,
      );
      try {
        await assert.rejects(impostor.join(address), { code: "FORBIDDEN" });
      } finally {
        impostor.close();
      }
    }
    assert.deepEqual(host.status(room.id).pending, []);
    controller.abort();
    guest.stop(room.id);
    await assert.rejects(remote.fetchResource(hostImage, {}));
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
      const reopened = lanTarget(host);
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
  // 缩短退避便于观察；终态断线若误触发重连会在等待中暴露。
  const guest = new LanService(guestDir, async () => guestContext, router, {
    reconnect: { delaysMs: [20, 40] },
  });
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
    const getAddress = () => lanTarget(fixture.host);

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
    // 房主告知原因的断线是终态，不进入自动重连。
    await Bun.sleep(100);
    assert.equal(fixture.guest.status(fixture.room.id).connection, "disconnected");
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
    await Bun.sleep(100);
    assert.equal(fixture.guest.status(fixture.room.id).connection, "disconnected");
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

function assertRoomError(reason: string) {
  return (error: unknown) => {
    assert(error && typeof error === "object" && "code" in error);
    assert.equal(error.code, "PRECONDITION_FAILED");
    assert.equal((error as { data?: { reason?: string } }).data?.reason, reason);
    return true;
  };
}

async function joinApproved(fixture: Awaited<ReturnType<typeof createMinimalLanFixture>>) {
  const address = lanTarget(fixture.host);
  const first = await fixture.guest.join(address);
  if (first.status === "pending") {
    await fixture.host.decide(
      fixture.room.id,
      fixture.host.status(fixture.room.id).pending[0]!.id,
      true,
    );
    assert.equal((await fixture.guest.join(address)).status, "approved");
  } else assert.equal(first.status, "approved");
}

test("LAN 网络断开后自动重连：同一远端续用房间 RPC 与资源，重连中返回 ROOM_RECONNECTING，白名单清除后停止", async () => {
  const fixture = await createMinimalLanFixture();
  const { room } = fixture;
  const ports = new MessageChannel();
  try {
    await fixture.host.host(room.id);
    await joinApproved(fixture);
    await fixture.guest.moduleResources(room.id);
    const cacheRoomsDir = join(fixture.guestDir, "cache", "room-modules", "rooms");
    const cacheBlobsDir = join(fixture.guestDir, "cache", "room-modules", "blobs");
    assert((await readdir(cacheRoomsDir)).includes(`${room.id}.json`));
    new PortHandler(router, { clientInterceptors: [lanForwarder] }).upgrade(ports.port1, {
      context: { ...fixture.guestContext, lan: fixture.guest },
    });
    const client: RouterClient<typeof router> = createORPCClient(
      new PortLink({ port: ports.port2 }),
    );
    const remote = fixture.guest.remote(room.id)!;
    const direct: RouterClient<typeof router> = createORPCClient(remote.link);
    const members = hostRoom(fixture.host).room.members;
    const image = `tarp://document/${encodeURIComponent(`room-module:${room.id}`)}?path=&image=cover.png`;

    // 加密连接意外断开：访客进入重连中，房间请求返回可识别的重连错误，图片暂不可用。
    const lost = guestPeer(fixture.guest, room.id);
    lost.close();
    assert.equal(fixture.guest.status(room.id).connection, "reconnecting");
    assert.equal(fixture.guest.status(room.id).reconnect?.attempt, 0);
    await assert.rejects(
      client.game.steering.get({ roomId: room.id }),
      assertRoomError("ROOM_RECONNECTING"),
    );
    assert.equal((await fixture.guest.media(image, "GET"))?.status, 503);

    // 房主按白名单免审批，新连接替换旧连接；远端对象与此前创建的客户端继续可用。
    await waitFor(() => fixture.guest.status(room.id).connection === "connected", 5000);
    assert.equal(fixture.guest.remote(room.id), remote);
    assert.notEqual(guestPeer(fixture.guest, room.id), lost);
    assert.equal(fixture.guest.status(room.id).reconnect, null);
    assert.equal(fixture.host.status(room.id).pending.length, 0);
    assert.equal((await client.game.steering.get({ roomId: room.id })).isHost, false);
    assert.equal((await direct.game.steering.get({ roomId: room.id })).isHost, false);
    await waitFor(() => members.size === 1);
    assert.equal((await fixture.guest.media(image, "GET"))?.status, 200);
    assert.equal((await fixture.guest.moduleResources(room.id)).room.id, room.id);

    // 仍在连接时 forgetRecent 不删除缓存。
    await fixture.guest.forgetRecent(room.id);
    assert((await readdir(cacheRoomsDir)).includes(`${room.id}.json`));

    // 房主清除白名单后重连只会得到待审批，访客停止重连并显示断线，房主不残留申请。
    await memberProofs(fixture.hostContext.sessionsRoot, room.id).update((saved) => {
      delete saved[fixture.guestPlayer.id];
      return saved;
    });
    guestPeer(fixture.guest, room.id).close();
    await waitFor(() => fixture.guest.status(room.id).connection === "disconnected", 5000);
    assert.equal(fixture.guest.status(room.id).disconnectReason, "network");
    await assert.rejects(
      client.game.steering.get({ roomId: room.id }),
      assertRoomError("ROOM_DISCONNECTED"),
    );
    await waitFor(() => fixture.host.status(room.id).pending.length === 0);
    await fixture.guest.forgetRecent(room.id);
    assert.deepEqual(await readdir(cacheRoomsDir), []);
    assert.deepEqual(await readdir(cacheBlobsDir), []);
  } finally {
    ports.port1.close();
    ports.port2.close();
    await fixture.cleanup();
  }
}, 15_000);

test("LAN 自动重连遇到房主身份变化即停止，可手动取消，超过总时长后标记断线", async () => {
  const fixture = await createMinimalLanFixture();
  const { room } = fixture;
  try {
    await fixture.host.host(room.id);
    await joinApproved(fixture);
    // 房主身份私钥变化：重连在提交玩家签名前拒绝，不再重试。
    const identity = join(fixture.hostDir, "room-identity.json");
    const saved = await Bun.file(identity).bytes();
    await rm(identity);
    guestPeer(fixture.guest, room.id).close();
    await waitFor(() => fixture.guest.status(room.id).connection === "disconnected", 5000);
    assert.equal(fixture.guest.status(room.id).disconnectReason, "network");
    assert.equal(fixture.host.status(room.id).pending.length, 0);
    await Bun.write(identity, saved);

    // 手动取消立即进入断线提示，之后不再尝试。
    await joinApproved(fixture);
    guestPeer(fixture.guest, room.id).close();
    assert.equal(fixture.guest.status(room.id).connection, "reconnecting");
    assert.equal(fixture.guest.cancelReconnect(room.id).connection, "disconnected");
    await Bun.sleep(100);
    assert.equal(fixture.guest.status(room.id).connection, "disconnected");

    // 房主入口不可达时持续退避，5 分钟后放弃。
    await joinApproved(fixture);
    hostRoom(fixture.host).server.stop();
    // 建连前创建的真实计时器（审批、认证期限）可能在推进期间被清除。
    useFakeTimers({ shouldClearNativeTimers: true });
    guestPeer(fixture.guest, room.id).close();
    const status = fixture.guest.status(room.id);
    assert.equal(status.connection, "reconnecting");
    assert.equal(status.reconnect!.giveUpAt - Date.now(), 5 * 60_000);
    await advanceTimersByTimeAsync(5 * 60_000 - 1);
    assert.equal(fixture.guest.status(room.id).connection, "reconnecting");
    assert(fixture.guest.status(room.id).reconnect!.attempt >= 1);
    await advanceTimersByTimeAsync(1);
    assert.equal(fixture.guest.status(room.id).connection, "disconnected");
    assert.equal(fixture.guest.status(room.id).disconnectReason, "network");
  } finally {
    useRealTimers();
    await fixture.cleanup();
  }
}, 15_000);

test("访客固定房主公钥：房主身份变化时先于提交玩家签名拒绝，移除最近加入后重新信任", async () => {
  const fixture = await createMinimalLanFixture();
  try {
    await fixture.host.host(fixture.room.id);
    const address = lanTarget(fixture.host);
    assert.equal((await fixture.guest.join(address)).status, "pending");
    await fixture.host.decide(
      fixture.room.id,
      fixture.host.status(fixture.room.id).pending[0]!.id,
      true,
    );
    assert.equal((await fixture.guest.join(address)).status, "approved");
    fixture.guest.stop(fixture.room.id);
    // 最近加入记录不向界面暴露房主指纹。
    assert.deepEqual(Object.keys((await fixture.guest.recent())[0]!).sort(), [
      "joinedAt",
      "name",
      "roomId",
      "target",
    ]);

    // 房主换了身份密钥（换机器或冒充者），即使冒险 ID 相同也拒绝。
    await rm(join(fixture.hostDir, "room-identity.json"));
    // 访客提交玩家签名后房主才会登记成员并通知界面；拒绝发生在此之前。
    let admitted = 0;
    const unsubscribe = fixture.host.subscribe(fixture.room.id, () => admitted++);
    await assert.rejects(fixture.guest.join(address), (error: unknown) => {
      assert(error instanceof OnlineError);
      assert.equal(error.code, "HOST_IDENTITY_MISMATCH");
      assert.match(error.message, /最近加入中移除/);
      return true;
    });
    assert.equal(fixture.guest.remote(fixture.room.id), undefined);
    await Bun.sleep(50);
    unsubscribe();
    assert.equal(admitted, 0);

    // 用户确认后移除最近加入，再次加入按首次信任记录新公钥。
    await fixture.guest.forgetRecent(fixture.room.id);
    assert.equal((await fixture.guest.join(address)).status, "approved");
    fixture.guest.stop(fixture.room.id);
    assert.equal((await fixture.guest.join(address)).status, "approved");
  } finally {
    await fixture.cleanup();
  }
});

test("内网信令入口拒绝浏览器来源、超大请求体、超量握手与过快请求", async () => {
  const { NativePeer } = await import("../online/native-peer");
  const accepted: InstanceType<typeof NativePeer>[] = [];
  const offers: InstanceType<typeof NativePeer>[] = [];
  const server = new LanSignalServer(
    (peer) => accepted.push(peer),
    () => 0,
    16,
  );
  const base = `http://127.0.0.1:${server.port}/signal`;
  const post = (body: string, headers: Record<string, string> = {}) =>
    fetch(base, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...headers },
      body,
    });
  async function offer() {
    const peer = new NativePeer({ initiator: true, iceServers: [], onSignal: () => {} });
    offers.push(peer);
    return JSON.stringify({ protocolVersion: 1, description: await peer.gatheredDescription() });
  }
  try {
    const valid = await offer();
    assert.equal((await post(valid, { Origin: "https://example.com" })).status, 403);
    assert.equal((await fetch(base)).status, 405);
    assert([400, 413].includes((await post("x".repeat(256 * 1024))).status));
    assert.equal((await post(JSON.stringify({ protocolVersion: 1 }))).status, 400);
    assert.equal(accepted.length, 0);
    // 访客不完成握手时，房主最多同时保留 8 个握手中的连接。
    for (let i = 0; i < 8; i++) assert.equal((await post(await offer())).status, 200);
    assert.equal(accepted.length, 8);
    assert.equal((await post(await offer())).status, 429);
    for (const peer of accepted) peer.close();
    // 每分钟请求总数有上限，无效请求同样计数。
    let limited = false;
    for (let i = 0; i < 64 && !limited; i++) limited = (await post("{}")).status === 429;
    assert(limited);
  } finally {
    server.stop();
    for (const peer of [...accepted, ...offers]) peer.close();
  }
}, 15_000);

test("P2P 图片未读取就中断和模组清单失败都不会占住后续下载名额", async () => {
  const fixture = await createMinimalLanFixture();
  const { guest, room } = fixture;
  const streams: ReadableStreamDefaultController<Uint8Array>[] = [];
  let cancelled = 0;
  guest.guest.attachRemote(room.id, {
    link: {
      call: async () => {
        throw Error("测试不应调用游戏接口");
      },
    },
    controller: new AbortController(),
    closed: false,
    close: () => {},
    fetchResource: async (path) =>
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

test("入房申请一次调用等到房主同意或拒绝，进度经 watchProgress 推送", async () => {
  const fixture = await createMinimalLanFixture();
  const { room } = fixture;
  const ports = new MessageChannel();
  const controller = new AbortController();
  const testRouter = { lan: lanRouter };
  const other = new LanService(
    join(fixture.root, "other"),
    async () => ({
      ...fixture.guestContext,
      sessionsRoot: join(fixture.root, "other", "sessions"),
      player: { id: randomUUID(), nickname: "另一位访客" },
    }),
    router,
  );
  try {
    await mkdir(join(fixture.root, "other", "sessions"), { recursive: true });
    await fixture.host.host(room.id);
    new PortHandler(testRouter).upgrade(ports.port1, {
      context: { ...fixture.guestContext, lan: fixture.guest },
    });
    const client: RouterClient<typeof testRouter> = createORPCClient(
      new PortLink({ port: ports.port2 }),
    );
    const address = lanTarget(fixture.host);
    const progress = await client.lan.watchProgress(
      { target: address },
      { signal: controller.signal },
    );
    assert.deepEqual((await progress.next()).value, { progress: null });
    const nextStage = async (stage: string) => {
      for (;;) {
        const next = await progress.next();
        assert.equal(next.done, false);
        if (next.value?.progress?.stage === stage) return next.value.progress;
      }
    };

    // 渲染端只调用一次 join：主进程在同一连接上等待审批，房主同意后直接返回结果。
    const joining = client.lan.join({ address });
    assert((await nextStage("approval")).startedAt > 0);
    await waitFor(() => fixture.host.status(room.id).pending.length === 1);
    await fixture.host.decide(room.id, fixture.host.status(room.id).pending[0]!.id, true);
    assert.deepEqual(await joining, { status: "approved", roomId: room.id });
    await nextStage("connected");
    assert.equal(fixture.guest.status(room.id).connection, "connected");

    // 房主拒绝同样即时送达，等待中的申请不需要轮询或重新签名。
    const rejected = other.join(address, undefined, undefined, true);
    await waitFor(() => fixture.host.status(room.id).pending.length === 1);
    await fixture.host.decide(room.id, fixture.host.status(room.id).pending[0]!.id, false);
    assert.deepEqual(await rejected, { status: "rejected", roomId: room.id });
    assert.equal(other.remote(room.id), undefined);

    // 取消申请：等待中的调用失败，房主侧申请随连接关闭而清除。
    const cancelled = other.join(address, undefined, undefined, true);
    await waitFor(() => fixture.host.status(room.id).pending.length === 1);
    other.cancelJoin(address);
    await assert.rejects(cancelled);
    await waitFor(() => fixture.host.status(room.id).pending.length === 0);
  } finally {
    controller.abort();
    ports.port1.close();
    ports.port2.close();
    other.close();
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
    const address = lanTarget(fixture.host);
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
