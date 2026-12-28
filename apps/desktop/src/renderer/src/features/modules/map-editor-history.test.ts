import { expect, test } from "bun:test";

import { pushMapEdit, redoMapEdit, undoMapEdit, type MapEditHistory } from "./map-editor-history";

const wall = (x: number) => ({
  kind: "wall" as const,
  points: [
    [x, 0],
    [x + 1, 1],
  ] as [[number, number], [number, number]],
});

test("地图编辑历史支持撤销、重做，新增编辑会清空重做栈", () => {
  const empty: MapEditHistory = { past: [], future: [] };
  const first = pushMapEdit(empty, wall(1));
  const second = pushMapEdit(first, wall(2));
  const undone = undoMapEdit(second);
  expect(undone.past).toEqual([wall(1)]);
  expect(undone.future).toEqual([wall(2)]);
  expect(redoMapEdit(undone)).toEqual(second);
  expect(pushMapEdit(undone, wall(3)).future).toEqual([]);
});

test("地点与区域编辑同样接入撤销与重做栈", () => {
  const addLocation = {
    kind: "location" as const,
    location: { id: "loc-1", name: "酒馆", at: [10, 20] as [number, number] },
  };
  const moveLocation = {
    layer: "locations" as const,
    index: 0,
    vertex: 0,
    at: [30, 40] as [number, number],
  };
  const addRegion = {
    kind: "region" as const,
    region: {
      id: "r1",
      name: "大厅",
      points: [
        [0, 0],
        [50, 0],
        [50, 50],
      ] as [number, number][],
      secret: false,
    },
  };
  const state = pushMapEdit(
    pushMapEdit(pushMapEdit({ past: [], future: [] }, addLocation), moveLocation),
    addRegion,
  );
  const backOne = undoMapEdit(state);
  expect(backOne.past).toEqual([addLocation, moveLocation]);
  expect(backOne.future).toEqual([addRegion]);
  const backTwo = undoMapEdit(backOne);
  expect(backTwo.past).toEqual([addLocation]);
  expect(redoMapEdit(backTwo)).toEqual(backOne);
});
