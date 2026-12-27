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
