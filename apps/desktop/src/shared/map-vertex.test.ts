import { expect, test } from "bun:test";

import type { MapConfig } from "@jointarp/module/map";

import { applyMapEdit, editPoint, nextMapObjectId, polygonCentroid } from "./map-vertex";

const baseOverview: MapConfig = {
  name: "世界",
  type: "overview",
  image: "world.png",
  width: 500,
  height: 400,
  grid: { type: "none", pixelsPerUnit: 1, unit: "公里" },
  walls: [],
  doors: [],
  regions: [],
  locations: [],
  connections: [],
  starts: [],
  tokens: [],
};

const baseScene: MapConfig = {
  ...baseOverview,
  name: "酒馆",
  type: "scene",
  grid: { type: "none", pixelsPerUnit: 10, unit: "米" },
};

test("概览地点新增、拖动、修改与删除", () => {
  const added = applyMapEdit(baseOverview, {
    kind: "location",
    location: { id: "loc-1", name: "酒馆", at: [50, 60] },
  });
  expect(editPoint(added, { layer: "locations", index: 0, vertex: 0, at: [0, 0] })).toEqual([
    50, 60,
  ]);
  const moved = applyMapEdit(added, { layer: "locations", index: 0, vertex: 0, at: [90, 120] });
  expect(moved.locations[0].at).toEqual([90, 120]);
  const updated = applyMapEdit(moved, {
    kind: "updateLocation",
    index: 0,
    location: { id: "inn", name: "老橡树酒馆", at: [90, 120], scene: "tavern" },
  });
  expect(updated.locations[0]).toEqual({
    id: "inn",
    name: "老橡树酒馆",
    at: [90, 120],
    scene: "tavern",
  });
  const deleted = applyMapEdit(updated, { kind: "delete", layer: "locations", index: 0 });
  expect(deleted.locations).toEqual([]);
  expect(() =>
    applyMapEdit(baseScene, {
      kind: "location",
      location: { id: "bad", name: "不允许", at: [10, 10] },
    }),
  ).toThrow("场景地图不能配置概览地点");
});

test("场景区域新增、顶点调整、修改、删除与重复标识校验", () => {
  const added = applyMapEdit(baseScene, {
    kind: "region",
    region: {
      id: "hall",
      name: "大厅",
      points: [
        [0, 0],
        [100, 0],
        [100, 100],
      ],
      secret: false,
    },
  });
  expect(() =>
    applyMapEdit(added, {
      kind: "region",
      region: {
        id: "hall",
        points: [
          [0, 0],
          [10, 0],
          [10, 10],
        ],
        secret: false,
      },
    }),
  ).toThrow("标识重复：hall");

  const moved = applyMapEdit(added, { layer: "regions", index: 0, vertex: 1, at: [150, 0] });
  expect(moved.regions[0].points[1]).toEqual([150, 0]);
  const updated = applyMapEdit(moved, {
    kind: "updateRegion",
    index: 0,
    region: {
      id: "main-hall",
      name: "主厅",
      points: moved.regions[0].points,
      secret: true,
      note: "暗格在壁炉后",
    },
  });
  expect(updated.regions[0].secret).toBe(true);
  expect(updated.regions[0].note).toBe("暗格在壁炉后");
  expect(applyMapEdit(updated, { kind: "delete", layer: "regions", index: 0 }).regions).toEqual([]);
});

test("起点默认切换、重命名同步连接与元数据编辑", () => {
  const withStarts: MapConfig = {
    ...baseScene,
    starts: [
      { id: "a", name: "前门", at: [10, 10], default: true },
      { id: "b", name: "后门", at: [80, 10] },
    ],
    connections: [{ from: "b", map: "other", to: "entry", oneWay: false }],
  };
  const switched = applyMapEdit(withStarts, {
    kind: "updateStart",
    index: 1,
    start: { id: "back", name: "后门", at: [80, 10], default: true },
  });
  expect(switched.starts[0].default).toBeUndefined();
  expect(switched.starts[1]).toEqual({ id: "back", name: "后门", at: [80, 10], default: true });
  expect(switched.connections[0].from).toBe("back");

  const meta = applyMapEdit(switched, {
    kind: "meta",
    name: "新名称",
    description: "测试说明",
    grid: { type: "square", size: 50, distance: 1, unit: "米", diagonal: "equal", offset: [0, 0] },
  });
  expect(meta.name).toBe("新名称");
  expect(meta.description).toBe("测试说明");
  expect(meta.grid.type).toBe("square");
});

test("polygonCentroid 与 nextMapObjectId", () => {
  expect(
    polygonCentroid([
      [0, 0],
      [100, 0],
      [100, 100],
      [0, 100],
    ]),
  ).toEqual([50, 50]);
  const map: MapConfig = {
    ...baseOverview,
    locations: [{ id: "地点-1", name: "一", at: [0, 0] }],
    regions: [
      {
        id: "地点-2",
        points: [
          [0, 0],
          [1, 0],
          [0, 1],
        ],
        secret: false,
      },
    ],
  };
  expect(nextMapObjectId(map, "地点")).toBe("地点-3");
});
