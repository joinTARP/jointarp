import { expect, test } from "bun:test";

import { dieFor, faceLabelsFor } from "./DiceTray";

test("d6 停稳时只在 front face 显示真实结果", () => {
  const labels = faceLabelsFor(6, 4, undefined, "settled", 1, 2, 6);

  expect(labels[2]).toBe("4");
  expect(labels.filter((label) => label === "4")).toHaveLength(1);
});

test("翻滚时每面的刻字保持固定，停稳后仍然各不重复", () => {
  for (const sides of [4, 6, 8, 10, 12, 20]) {
    const labels = faceLabelsFor(sides, sides, undefined, "throwing", 0.12, 0, sides);
    expect(faceLabelsFor(sides, sides, undefined, "throwing", 0.63, 0, sides)).toEqual(labels);
    expect(faceLabelsFor(sides, sides, undefined, "settled", 1, 0, sides)).toEqual(labels);
    expect(new Set(labels).size).toBe(sides);
    expect(labels[0]).toBe(String(sides));
  }
});

test("百分骰的十位和个位分别固定在两颗 d10 上，100 显示为 00 和 0", () => {
  for (const [value, tens, units] of [
    [100, "00", "0"],
    [5, "00", "5"],
    [78, "70", "8"],
    [42, "40", "2"],
    [90, "90", "0"],
  ] as const) {
    for (const digit of ["tens", "units"] as const) {
      const labels = faceLabelsFor(10, value, digit, "settled", 1, 3, 10);
      expect(labels[3]).toBe(digit === "tens" ? tens : units);
      expect(new Set(labels).size).toBe(10);
    }
  }
});

test("d6 的正反面点数之和始终为七", () => {
  for (let value = 1; value <= 6; value++) {
    const labels = faceLabelsFor(6, value, undefined, "settled", 1, 0, 6);
    expect(labels[0]).toBe(String(value));
    for (let i = 0; i < 3; i++) expect(Number(labels[i]) + Number(labels[5 - i])).toBe(7);
  }
});

test("投掷前后刻字保持在原面，落定时只有结果面正对玩家", () => {
  for (const sides of [4, 6, 8, 10, 12, 20, 100]) {
    for (const digit of sides === 100 ? (["tens", "units"] as const) : [undefined]) {
      const spec = { sides: digit ? 10 : sides, digit };
      const before = dieFor(spec, 0, "waiting");
      for (let value = 1; value <= sides; value++) {
        const after = dieFor({ ...spec, value }, 0, "settled");
        expect(after.labels).toEqual(before.labels);
        const front = after.faces.reduce((a, b) => (a.normal[2] > b.normal[2] ? a : b));
        const expected =
          digit === "tens"
            ? Math.floor((value % 100) / 10) + "0"
            : String(digit ? value % 10 : value);
        expect(after.labels[after.faces.indexOf(front)]).toBe(expected);
      }
    }
  }
});
