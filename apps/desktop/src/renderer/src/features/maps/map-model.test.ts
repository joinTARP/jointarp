import { expect, mock, test } from "bun:test";

import {
  createExploration,
  encodeExploration,
  explorationGrid,
  markExplored,
} from "@jointarp/module/map-geometry";

mock.module("../../desktop-rpc", () => ({ desktopRpc: { game: {} }, desktopOrpc: {} }));
mock.module("../sessions/local-room-module", () => ({ localRoomModuleLoader: {} }));
mock.module("../sessions/room-connection", () => ({ roomConnection: () => ({}) }));
mock.module("../sessions/use-room-state", () => ({
  roomEntitiesDocuments: () => [],
  useRoomReplicaSelector: () => undefined,
}));

const { summarizePlan } = await import("./map-model");
type RoomMap = import("./map-model").RoomMap;

function makeMap(): RoomMap {
  const resource: RoomMap["resource"] = {
    id: "scene",
    name: "测试场景",
    type: "scene",
    path: "maps/scene.json",
    image: "scene.png",
    width: 1000,
    height: 600,
    grid: {
      type: "square",
      size: 100,
      distance: 5,
      unit: "尺",
      diagonal: "equal",
      offset: [0, 0],
    },
    walls: [
      [
        [500, 0],
        [500, 200],
      ],
      [
        [500, 300],
        [500, 600],
      ],
      [
        [800, 0],
        [800, 400],
      ],
    ],
  };
  const grid = explorationGrid(resource);
  const bits = createExploration(grid);
  markExplored(bits, grid, [
    [0, 0],
    [500, 0],
    [500, 600],
    [0, 600],
  ]);
  const view: RoomMap["view"] = {
    id: "scene",
    type: "scene",
    explored: encodeExploration(bits),
    visible: [],
    barriers: [
      [
        [800, 400],
        [800, 500],
      ],
    ],
    doors: [],
    tokens: [
      {
        id: "hero",
        at: [150, 250],
        size: 1,
        party: true,
      },
    ],
    locations: [],
  };
  return { resource, view };
}

test("summarizePlan 在未探索区穿墙或穿未揭示秘门时放行，在已探索区穿墙时拦截", () => {
  const map = makeMap();
  // 已探索房间直接穿外墙 => 拦截。
  expect(
    summarizePlan(map, {
      map: "scene",
      token: "hero",
      waypoints: [[650, 450]],
    }),
  ).toMatchObject({ blocked: true, explore: true, length: null });

  // 穿过中门进入未探索东室后再撞未知墙/未揭示秘门 => 放行，避免扫雷。
  expect(
    summarizePlan(map, {
      map: "scene",
      token: "hero",
      waypoints: [
        [650, 250],
        [900, 450],
      ],
    }),
  ).toMatchObject({ blocked: false, explore: true, length: null });
  expect(
    summarizePlan(map, {
      map: "scene",
      token: "hero",
      waypoints: [[900, 250]],
    }),
  ).toMatchObject({ blocked: false, explore: true, length: null });
});
