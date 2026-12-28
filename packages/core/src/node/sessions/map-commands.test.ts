import { test, onTestFinished } from "bun:test";
import { strict as assert } from "node:assert";
import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { loadModuleMaps } from "@jointarp/module/node/module-maps";
import { createTestModule } from "@jointarp/module/testing/test-module";

import type { ChatMessage } from "../../shared/game";
import { moveToken, readMap, seatPartyAtStart, updateMap } from "./map-commands";
import { mapPositionPrompt, movementPrompt } from "./map-description";
import { prepareMovement } from "./map-intent";
import { projectMapSection } from "./map-projection";
import { initialMapState, MAX_MAP_INTENTS, readMapState, recordIntent } from "./map-state";
import { updateAdventure } from "./room-storage";
import { gameDirectoryForDatabase } from "./session-paths";
import { createSession, openSessionDatabase } from "./session-store";

const player = "8d03c680-4f8d-4d9e-ae52-6f95eaee7232";

async function room(prepare?: (root: string) => Promise<void>) {
  const f = await createTestModule();
  onTestFinished(f.cleanup);
  await prepare?.(f.modulePath);
  const created = await createSession(f.sessions, f.modulePath, "地图命令");
  updateAdventure(join(f.sessions, created.id), (adventure) => {
    adventure.party.characters.find(
      (character) => character.sourcePath === "角色/旅人.json",
    )!.playerId = player;
    return adventure;
  });
  const db = await openSessionDatabase(f.sessions, created.id);
  onTestFinished(() => db.close());
  return { db, roomId: created.id, sessions: f.sessions };
}

test("单起点地图在入队时把队伍角色放到起点", async () => {
  const { db } = await room();
  await seatPartyAtStart(db);
  const state = readMapState(db);
  assert.equal(state.maps["测试场景"]!.known, true);
  assert.deepEqual(state.tokens["角色/旅人"]?.at, [150, 250]);
  const at = state.tokens["角色/旅人"]!.at;
  await seatPartyAtStart(db);
  assert.deepEqual(readMapState(db).tokens["角色/旅人"]?.at, at);
});

test("主持放置队伍角色后地图对玩家可见，读取结果包含区域、门、标记与探索比例", async () => {
  const { db } = await room();
  const placed = await updateMap(db, {
    action: "place",
    map: "测试场景",
    document: "角色/旅人.json",
    at: { start: "入口" },
  });
  assert.deepEqual(placed, {
    token: "角色/旅人",
    map: "测试场景",
    at: [7.5, 12.5],
    regions: ["西室"],
  });
  assert.equal(readMapState(db).maps["测试场景"]!.known, true);
  await assert.rejects(
    updateMap(db, {
      action: "place",
      map: "测试场景",
      document: "不存在/文档",
      at: { x: 1, y: 1 },
    }),
    /文档不存在/,
  );

  const map = readMap(db, "测试场景") as ReturnType<typeof readMap> & Record<string, any>;
  assert.deepEqual(map.scale, { grid: "square", cell: 5, unit: "尺", diagonal: "equal" });
  assert.equal(map.regions.find((region: any) => region.id === "西室").explored, 1);
  assert.equal(map.regions.find((region: any) => region.id === "东室").explored, 0);
  assert.deepEqual(map.doors.find((door: any) => door.id === "中门").between.sort(), [
    "东室",
    "西室",
  ]);
  assert.deepEqual(map.doors.find((door: any) => door.id === "暗门").revealed, false);
  assert.equal(map.tokens.find((token: any) => token.id === "守望者").visible, false);
  assert.equal(map.tokens.find((token: any) => token.id === "角色/旅人").party, true);

  const line = mapPositionPrompt(db);
  assert.match(line, /旅人\[角色\/旅人\] 西室 \(7\.5, 12\.5\)/);
  assert.match(line, /守望者\[守望者\] 东室 \(32\.5, 12\.5\) 视野外/);

  await assert.rejects(
    updateMap(db, { action: "reveal", map: "测试场景", door: "中门" }),
    /不是秘门/,
  );
  await updateMap(db, { action: "door", map: "测试场景", door: "暗门", open: true });
  assert.deepEqual(readMapState(db).maps["测试场景"]!.doors["暗门"], {
    open: true,
    revealed: true,
  });
});

test("移动意图只允许本人角色且不能穿墙，主持说明标注区域、门与终点重叠，执行时停在关闭的门前", async () => {
  const { db, roomId } = await room();
  await updateMap(db, {
    action: "place",
    map: "测试场景",
    document: "角色/旅人",
    at: { start: "入口" },
  });
  const input = {
    token: "角色/旅人",
    map: "测试场景",
    waypoints: [[650, 250]] as [number, number][],
  };
  assert.throws(() => prepareMovement(db, randomUUID(), input), /自己的角色/);
  assert.throws(
    () => prepareMovement(db, player, { ...input, waypoints: [[650, 450]] }),
    /不能穿过墙/,
  );
  assert.throws(
    () => prepareMovement(db, player, { ...input, waypoints: [[900, 450]] }),
    /不能穿过墙/,
  );
  const intent = prepareMovement(db, player, input);
  assert.deepEqual(
    { from: intent.from, length: intent.length, explore: intent.explore, unit: intent.unit },
    { from: [150, 250], length: null, explore: true, unit: "尺" },
  );

  const messageId = randomUUID();
  const message: ChatMessage = {
    id: messageId,
    sequence: 1,
    roomId,
    createdAt: new Date().toISOString(),
    status: "complete",
    revision: 0,
    kind: "message",
    author: { kind: "player", id: player, label: "玩家" },
    text: "去看看守望者",
    intent: "action",
    mentions: [],
    movement: intent,
  };
  db.run(
    db.query.insertInto("chat_messages").values({ id: messageId, data: JSON.stringify(message) }),
  );
  const prompt = movementPrompt(db, messageId, intent);
  assert.match(prompt, /经过门 中门（关）/);
  assert.match(prompt, /进入东室/);
  assert.match(prompt, /终点与 守望者\[守望者\] 重叠/);
  assert.match(prompt, /终点在未探索区域/);
  assert.match(prompt, new RegExp(`intent: "${messageId}"`));

  const stopped = await moveToken(db, { intent: messageId });
  assert.equal(stopped.stoppedBy, "门 中门 关闭");
  assert.deepEqual(stopped.at, [22.5, 12.5]);
  assert.deepEqual(readMapState(db).intents[messageId], {
    status: "moving",
    progress: stopped.moved,
  });

  await updateMap(db, { action: "door", map: "测试场景", door: "中门", open: true });
  const moved = await moveToken(db, { token: "角色/旅人", to: { near: "守望者", side: "west" } });
  assert.deepEqual(moved.at, [27.5, 12.5]);
  assert.deepEqual(moved.regions, ["东室"]);
  await assert.rejects(moveToken(db, { token: "角色/旅人", to: { region: "暗室" } }), /无法到达/);
});

test("穿过未探索区域墙线与未揭示秘门的移动意图不被提前拦截，执行时安全停在墙前", async () => {
  const { db, roomId } = await room();
  await updateMap(db, {
    action: "place",
    map: "测试场景",
    document: "角色/旅人",
    at: { start: "入口" },
  });
  // 从入口穿过中门进入未探索东室，再撞向 x=800 的未知墙线（未揭示暗门附近）。
  const unknownWallInput = {
    token: "角色/旅人",
    map: "测试场景",
    waypoints: [
      [650, 250],
      [900, 450],
    ] as [number, number][],
  };
  const intent = prepareMovement(db, player, unknownWallInput);
  assert.deepEqual(
    { from: intent.from, length: intent.length, explore: intent.explore, unit: intent.unit },
    { from: [150, 250], length: null, explore: true, unit: "尺" },
  );

  // 打开中门后按该意图执行，应安全停在 x=800 的墙前并返回 stoppedBy。
  await updateMap(db, { action: "door", map: "测试场景", door: "中门", open: true });
  const messageId = randomUUID();
  const message: ChatMessage = {
    id: messageId,
    sequence: 1,
    roomId,
    createdAt: new Date().toISOString(),
    status: "complete",
    revision: 0,
    kind: "message",
    author: { kind: "player", id: player, label: "玩家" },
    text: "穿过东室继续往里走",
    intent: "action",
    mentions: [],
    movement: intent,
  };
  db.run(
    db.query.insertInto("chat_messages").values({ id: messageId, data: JSON.stringify(message) }),
  );
  const stopped = await moveToken(db, { intent: messageId });
  assert.equal(stopped.stoppedBy, "墙");
  assert.ok(stopped.at[0] < 40);
  assert.ok(stopped.remaining > 0);
});

test("概览地图只能提交固定地点，并在主持确认后移动到地点坐标", async () => {
  const { db, roomId } = await room(async (root) => {
    const [base] = await loadModuleMaps(root);
    await writeFile(join(root, "地点/集合点.json"), JSON.stringify({ discovered: false }));
    await writeFile(
      join(root, ".types/地点.fields.json"),
      JSON.stringify({ fields: { discovered: { type: "boolean", mutable: true } } }),
    );
    await writeFile(
      join(root, "maps/城镇.json"),
      JSON.stringify({
        ...base!.config,
        name: "城镇概览",
        type: "overview",
        walls: [],
        doors: [],
        regions: [],
        starts: [],
        tokens: [],
        locations: [
          {
            id: "tavern",
            name: "老酒馆",
            at: [650, 250],
            document: "地点/集合点",
            scene: "测试场景",
          },
          { id: "church", name: "旧教堂", at: [850, 450] },
        ],
      }),
    );
  });
  await updateMap(db, {
    action: "place",
    map: "城镇",
    label: "镇长",
    at: { x: 42.5, y: 22.5 },
  });
  await updateMap(db, { action: "known", map: "城镇", known: true });
  const withoutPartyMap = readMap(db, "城镇") as ReturnType<typeof readMap> & Record<string, any>;
  assert.equal(withoutPartyMap.tokens.find((token: any) => token.id === "镇长").visible, true);
  assert.deepEqual(
    withoutPartyMap.locations.map((location: any) => [
      location.id,
      location.name,
      location.at,
      location.document,
      location.visible,
      location.scene,
    ]),
    [
      ["tavern", "老酒馆", [32.5, 12.5], "地点/集合点", false, "测试场景"],
      ["church", "旧教堂", [42.5, 22.5], undefined, true, undefined],
    ],
  );

  await updateMap(db, {
    action: "place",
    map: "城镇",
    document: "角色/旅人",
    at: { x: 7.5, y: 12.5 },
  });
  const map = readMap(db, "城镇") as ReturnType<typeof readMap> & Record<string, any>;
  assert.equal(map.type, "overview");
  assert.deepEqual(
    map.locations.map((location: any) => [
      location.id,
      location.name,
      location.at,
      location.document,
      location.visible,
      location.scene,
    ]),
    [
      ["tavern", "老酒馆", [32.5, 12.5], "地点/集合点", false, "测试场景"],
      ["church", "旧教堂", [42.5, 22.5], undefined, true, undefined],
    ],
  );

  assert.throws(
    () =>
      prepareMovement(db, player, {
        token: "角色/旅人",
        map: "城镇",
        location: "tavern",
      }),
    /没有可见地点/,
  );
  await mkdir(join(gameDirectoryForDatabase(db), "地点"), { recursive: true });
  await writeFile(
    join(gameDirectoryForDatabase(db), "地点/集合点.json"),
    JSON.stringify({ $overlay: 1, values: { discovered: true }, removed: [] }),
  );
  const revealedMap = readMap(db, "城镇") as ReturnType<typeof readMap> & Record<string, any>;
  assert.equal(revealedMap.locations.find((item: any) => item.id === "tavern").visible, true);

  const intent = prepareMovement(db, player, {
    token: "角色/旅人",
    map: "城镇",
    location: "tavern",
  });
  assert.equal("location" in intent && intent.location, "tavern");
  assert.equal("locationName" in intent && intent.locationName, "老酒馆");
  assert.equal("waypoints" in intent, false);
  assert.equal(intent.length, null);

  const messageId = randomUUID();
  const prompt = movementPrompt(db, messageId, intent);
  assert.match(prompt, /前往固定地点「老酒馆」/);
  assert.match(prompt, /map_move/);
  assert.match(prompt, new RegExp(`intent: "${messageId}"`));

  const message: ChatMessage = {
    id: messageId,
    sequence: 1,
    roomId,
    createdAt: new Date().toISOString(),
    status: "complete",
    revision: 0,
    kind: "message",
    author: { kind: "player", id: player, label: "玩家" },
    text: "去老酒馆",
    intent: "action",
    mentions: [],
    movement: intent,
  };
  db.run(
    db.query.insertInto("chat_messages").values({ id: messageId, data: JSON.stringify(message) }),
  );
  const moved = await moveToken(db, { intent: messageId });
  assert.deepEqual(moved.at, [32.5, 12.5]);
  assert.equal("location" in moved && moved.location, "tavern");
  assert.equal("locationName" in moved && moved.locationName, "老酒馆");
  assert.deepEqual(readMapState(db).intents[messageId], { status: "completed", progress: 1 });
  assert.equal(readMapState(db).tokens["角色/旅人"]!.map, "城镇");
  assert.deepEqual(readMapState(db).tokens["角色/旅人"]!.at, [650, 250]);
  const projected = projectMapSection(
    await loadModuleMaps(join(gameDirectoryForDatabase(db), "module")),
    readMapState(db),
    new Map(),
  );
  assert.deepEqual(projected.intents[messageId], { status: "completed", progress: 1 });

  // map_update place 支持 location 锚点（按 id 与 name 均支持，不存在时报错）
  const placedById = await updateMap(db, {
    action: "place",
    map: "城镇",
    document: "角色/旅人",
    at: { location: "church" },
  });
  assert.deepEqual(placedById.at, [42.5, 22.5]);
  const placedByName = await updateMap(db, {
    action: "place",
    map: "城镇",
    document: "角色/旅人",
    at: { location: "老酒馆" },
  });
  assert.deepEqual(placedByName.at, [32.5, 12.5]);
  await assert.rejects(
    updateMap(db, {
      action: "place",
      map: "城镇",
      document: "角色/旅人",
      at: { location: "不存在的地点" },
    }),
    /地图「城镇概览」没有地点「不存在的地点」/,
  );

  await assert.rejects(
    moveToken(db, { token: "角色/旅人", to: { x: 42.5, y: 22.5 } }),
    /概览地图不支持自由坐标寻路/,
  );
  assert.throws(
    () =>
      prepareMovement(db, player, {
        token: "角色/旅人",
        map: "城镇",
        waypoints: [[850, 450]],
      }),
    /概览地图只能前往固定地点/,
  );
});

test("概览地图支持非地点文档类型与自定义 visibleField 的读取、意图校验与移动", async () => {
  const { db, roomId } = await room(async (root) => {
    const [base] = await loadModuleMaps(root);
    await writeFile(
      join(root, ".types/据点.fields.json"),
      JSON.stringify({
        fields: {
          discovered: { type: "boolean", mutable: true },
          unlocked: { type: "boolean", mutable: true },
        },
      }),
    );
    await mkdir(join(root, "据点"), { recursive: true });
    await writeFile(
      join(root, "据点/旧港.json"),
      JSON.stringify({ discovered: true, unlocked: false }),
    );
    await writeFile(
      join(root, "maps/群岛.json"),
      JSON.stringify({
        ...base!.config,
        name: "群岛概览",
        type: "overview",
        walls: [],
        doors: [],
        regions: [],
        starts: [],
        tokens: [],
        locations: [
          {
            id: "harbor",
            name: "旧港",
            at: [650, 250],
            document: "据点/旧港",
            visibleField: "unlocked",
          },
        ],
      }),
    );
  });
  await updateMap(db, {
    action: "place",
    map: "群岛",
    document: "角色/旅人",
    at: { x: 7.5, y: 12.5 },
  });
  const hiddenMap = readMap(db, "群岛") as ReturnType<typeof readMap> & Record<string, any>;
  assert.deepEqual(hiddenMap.locations, [
    {
      id: "harbor",
      name: "旧港",
      at: [32.5, 12.5],
      document: "据点/旧港",
      visibleField: "unlocked",
      visible: false,
    },
  ]);
  assert.throws(
    () =>
      prepareMovement(db, player, {
        token: "角色/旅人",
        map: "群岛",
        location: "harbor",
      }),
    /没有可见地点/,
  );

  await mkdir(join(gameDirectoryForDatabase(db), "据点"), { recursive: true });
  await writeFile(
    join(gameDirectoryForDatabase(db), "据点/旧港.json"),
    JSON.stringify({ $overlay: 1, values: { unlocked: true }, removed: [] }),
  );
  const revealedMap = readMap(db, "群岛") as ReturnType<typeof readMap> & Record<string, any>;
  assert.equal(revealedMap.locations[0].visible, true);

  const intent = prepareMovement(db, player, {
    token: "角色/旅人",
    map: "群岛",
    location: "harbor",
  });
  const messageId = randomUUID();
  const message: ChatMessage = {
    id: messageId,
    sequence: 1,
    roomId,
    createdAt: new Date().toISOString(),
    status: "complete",
    revision: 0,
    kind: "message",
    author: { kind: "player", id: player, label: "玩家" },
    text: "前往旧港",
    intent: "action",
    mentions: [],
    movement: intent,
  };
  db.run(
    db.query.insertInto("chat_messages").values({ id: messageId, data: JSON.stringify(message) }),
  );
  const moved = await moveToken(db, { intent: messageId });
  assert.deepEqual(moved.at, [32.5, 12.5]);
  assert.equal("location" in moved && moved.location, "harbor");
  assert.equal(readMapState(db).intents[messageId]?.progress, 1);
});

test("移动意图经过关闭的门中断后，开门可用同一意图恢复并完成探索", async () => {
  const { db, roomId } = await room();
  await updateMap(db, {
    action: "place",
    map: "测试场景",
    document: "角色/旅人",
    at: { start: "入口" },
  });
  const messageId = randomUUID();
  const intent = prepareMovement(db, player, {
    token: "角色/旅人",
    map: "测试场景",
    waypoints: [[650, 250]],
  });
  const message: ChatMessage = {
    id: messageId,
    sequence: 1,
    roomId,
    createdAt: new Date().toISOString(),
    status: "complete",
    revision: 0,
    kind: "message",
    author: { kind: "player", id: player, label: "玩家" },
    text: "去看看守望者",
    intent: "action",
    mentions: [],
    movement: intent,
  };
  db.run(
    db.query.insertInto("chat_messages").values({ id: messageId, data: JSON.stringify(message) }),
  );

  const stopped = await moveToken(db, { intent: messageId, until: 100 });
  assert.equal(stopped.stoppedBy, "门 中门 关闭");
  assert.deepEqual(stopped.at, [22.5, 12.5]);
  assert.equal(stopped.moved, 15);
  assert.equal(stopped.remaining, 10);
  assert.deepEqual(readMapState(db).tokens["角色/旅人"]?.at, [450, 250]);
  assert.deepEqual(readMapState(db).intents[messageId], { status: "moving", progress: 15 });

  await updateMap(db, { action: "door", map: "测试场景", door: "中门", open: true });
  const resumed = await moveToken(db, { intent: messageId });
  assert.deepEqual(resumed.at, [32.5, 12.5]);
  assert.equal(resumed.moved, 10);
  assert.equal(resumed.remaining, 0);
  assert.deepEqual(resumed.entered, ["东室"]);
  assert.deepEqual(resumed.overlapping, ["守望者[守望者]"]);
  assert.deepEqual(resumed.regions, ["东室"]);
  assert.deepEqual(readMapState(db).tokens["角色/旅人"]?.at, [650, 250]);
  assert.deepEqual(readMapState(db).intents[messageId], { status: "completed", progress: 25 });
  const explored = readMap(db, "测试场景") as ReturnType<typeof readMap> & Record<string, any>;
  assert.ok(explored.regions.find((region: any) => region.id === "东室").explored > 0);
});

test("房间重启后恢复地图位置、门状态和探索记录", async () => {
  const { db, roomId, sessions } = await room();
  await updateMap(db, {
    action: "place",
    map: "测试场景",
    document: "角色/旅人",
    at: { start: "入口" },
  });
  await updateMap(db, { action: "door", map: "测试场景", door: "中门", open: true });
  await moveToken(db, { token: "角色/旅人", to: { region: "东室" } });

  const before = readMapState(db);
  const beforeMap = readMap(db, "测试场景");
  db.close();

  const reopened = await openSessionDatabase(sessions, roomId);
  onTestFinished(() => reopened.close());
  const after = readMapState(reopened);
  const afterMap = readMap(reopened, "测试场景");

  assert.deepEqual(after.tokens["角色/旅人"], before.tokens["角色/旅人"]);
  assert.deepEqual(after.maps["测试场景"]!.doors, before.maps["测试场景"]!.doors);
  assert.equal(after.maps["测试场景"]!.explored, before.maps["测试场景"]!.explored);
  assert.deepEqual(afterMap, beforeMap);
});

test("父子地图仅在两图均已知时公开关系，保持各自探索状态", async () => {
  const f = await createTestModule();
  onTestFinished(f.cleanup);
  const [base] = await loadModuleMaps(f.modulePath);
  const maps = [base!, { ...base!, id: "地下室", config: { ...base!.config, parent: base!.id } }];
  const state = initialMapState(maps);
  const views = () =>
    projectMapSection(maps, state, new Map()).maps.map(({ id, parent }) => [id, parent]);
  state.maps[base!.id]!.known = true;
  assert.deepEqual(views(), [[base!.id, undefined]]);
  state.maps[base!.id]!.known = false;
  state.maps["地下室"]!.known = true;
  assert.deepEqual(views(), [["地下室", undefined]]);
  state.maps[base!.id]!.known = true;
  assert.deepEqual(views(), [
    [base!.id, undefined],
    ["地下室", base!.id],
  ]);
});

test("主持通过配对楼梯，受阻整组回滚，分队保留位置，单向禁止返回", async () => {
  const { db } = await room(async (root) => {
    const [base] = await loadModuleMaps(root);
    const config = {
      ...base!.config,
      name: "二楼",
      tokens: [],
      starts: [
        { id: "楼梯", name: "楼梯", at: [150, 250] },
        { id: "滑道", name: "滑道", at: [250, 250] },
      ],
      connections: [
        { from: "楼梯", map: base!.id, to: "入口" },
        { from: "滑道", map: base!.id, to: "入口", oneWay: true },
      ],
    };
    await writeFile(join(root, "maps/二楼.json"), JSON.stringify(config));
  });
  const map = "测试场景",
    hero = "角色/旅人";
  await updateMap(db, { action: "place", map, at: { start: "入口" }, document: hero });
  await updateMap(db, { action: "place", map, at: { start: "入口" }, label: "同伴" });
  const go = {
    action: "traverse",
    map,
    from: "入口",
    target: "二楼",
    to: "楼梯",
    tokens: [hero, "同伴"],
  };
  const before = readMapState(db);
  await assert.rejects(updateMap(db, { ...go, tokens: [hero, "守望者"] }), /无法到达/);
  assert.deepEqual(readMapState(db), before);
  await assert.rejects(updateMap(db, { ...go, to: "滑道" }), /该方向/);
  await updateMap(db, { ...go, tokens: [hero] });
  const arrived = readMapState(db);
  assert.deepEqual(arrived.tokens[hero]!.at, [150, 250]);
  assert.equal(arrived.tokens["同伴"]!.map, map);
  assert.equal(arrived.maps["二楼"]!.known, true);
  assert.ok(arrived.maps["二楼"]!.explored);
  const back = {
    action: "traverse",
    map: "二楼",
    from: "楼梯",
    target: map,
    to: "入口",
    tokens: [hero],
  };
  await updateMap(db, back);
  await updateMap(db, go);
  const group = readMapState(db);
  assert.equal(group.tokens["同伴"]!.map, "二楼");
  assert.notDeepEqual(group.tokens["同伴"]!.at, group.tokens[hero]!.at);
});

test("cancel_intent 结案移动意图并保留已有进度与可选原因，拒绝无意图消息", async () => {
  const { db, roomId } = await room();
  await updateMap(db, {
    action: "place",
    map: "测试场景",
    document: "角色/旅人",
    at: { start: "入口" },
  });
  const intent = prepareMovement(db, player, {
    token: "角色/旅人",
    map: "测试场景",
    waypoints: [[650, 250]],
  });
  const insertMessage = (id: string, movement?: typeof intent) => {
    const message: ChatMessage = {
      id,
      sequence: 1,
      roomId,
      createdAt: new Date().toISOString(),
      status: "complete",
      revision: 0,
      kind: "message",
      author: { kind: "player", id: player, label: "玩家" },
      text: "出发",
      intent: "action",
      mentions: [],
      ...(movement ? { movement } : {}),
    };
    db.run(db.query.insertInto("chat_messages").values({ id, data: JSON.stringify(message) }));
  };

  const noIntentId = randomUUID();
  insertMessage(noIntentId);
  await assert.rejects(
    updateMap(db, { action: "cancel_intent", intent: noIntentId }),
    /没有移动意图/,
  );

  // 未出发直接取消（不传 reason）
  const unstartedId = randomUUID();
  insertMessage(unstartedId, intent);
  const cancelled = await updateMap(db, { action: "cancel_intent", intent: unstartedId });
  assert.deepEqual(cancelled, { intent: unstartedId, status: "cancelled", progress: 0 });
  assert.deepEqual(readMapState(db).intents[unstartedId], { status: "cancelled", progress: 0 });

  // 场景移动中断后取消（传 reason，保留累计 progress）
  const partialId = randomUUID();
  insertMessage(partialId, intent);
  await moveToken(db, { intent: partialId, until: 100 });
  assert.deepEqual(readMapState(db).intents[partialId], { status: "moving", progress: 15 });
  const aborted = await updateMap(db, {
    action: "cancel_intent",
    intent: partialId,
    reason: "被伏兵截停",
  });
  assert.deepEqual(aborted, {
    intent: partialId,
    status: "cancelled",
    progress: 15,
    reason: "被伏兵截停",
  });
  assert.deepEqual(readMapState(db).intents[partialId], {
    status: "cancelled",
    progress: 15,
    reason: "被伏兵截停",
  });
  const section = projectMapSection(
    await loadModuleMaps(join(gameDirectoryForDatabase(db), "module")),
    readMapState(db),
    new Map(),
  );
  assert.deepEqual(section.intents[partialId], {
    status: "cancelled",
    progress: 15,
    reason: "被伏兵截停",
  });
});

test("recordIntent 刷新插入顺序并按上限淘汰最早的意图记录", () => {
  const state = initialMapState([]);
  const ids = Array.from({ length: MAX_MAP_INTENTS + 2 }, () => randomUUID());
  for (let i = 0; i < MAX_MAP_INTENTS; i++)
    recordIntent(state, ids[i]!, { status: "completed", progress: i });
  assert.equal(Object.keys(state.intents).length, MAX_MAP_INTENTS);

  // 刷新第一条的插入顺序，新增条目应淘汰原本的第二条（ids[1]）
  recordIntent(state, ids[0]!, { status: "completed", progress: 999 });
  recordIntent(state, ids[MAX_MAP_INTENTS]!, { status: "moving", progress: 5 });
  assert.equal(Object.keys(state.intents).length, MAX_MAP_INTENTS);
  assert.equal(state.intents[ids[1]!], undefined);
  assert.deepEqual(state.intents[ids[0]!], { status: "completed", progress: 999 });
  assert.deepEqual(state.intents[ids[MAX_MAP_INTENTS]!], { status: "moving", progress: 5 });

  recordIntent(state, ids[MAX_MAP_INTENTS + 1]!, { status: "cancelled", progress: 0 });
  assert.equal(Object.keys(state.intents).length, MAX_MAP_INTENTS);
  assert.equal(state.intents[ids[2]!], undefined);
});

test("多图模组配置 default: true 起点时自动落位到该起点", async () => {
  const { db } = await room(async (root) => {
    const [base] = await loadModuleMaps(root);
    await writeFile(
      join(root, "maps/二图.json"),
      JSON.stringify({
        ...base!.config,
        name: "二图",
        tokens: [],
        starts: [
          { id: "侧门", name: "侧门", at: [150, 150] },
          { id: "主入口", name: "主入口", at: [250, 250], default: true },
        ],
      }),
    );
  });
  await seatPartyAtStart(db);
  const state = readMapState(db);
  assert.equal(state.maps["二图"]!.known, true);
  assert.equal(state.maps["测试场景"]!.known, false);
  assert.equal(state.tokens["角色/旅人"]?.map, "二图");
  assert.deepEqual(state.tokens["角色/旅人"]?.at, [250, 250]);
});
