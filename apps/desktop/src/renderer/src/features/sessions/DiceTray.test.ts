import { expect, test } from "bun:test";

import { HAND_RELEASE_DELAY_SEC, computeThrowHandPose } from "./dice-hand";
import {
  CAMERA_DIR,
  dot,
  rawMeshFor,
  restQuatFor,
  rotateVecByQuat,
  sampleDieFrame,
  trayBoundsFor,
  type DieSpec,
} from "./dice-physics";
import { simulateThrow } from "./dice-physics-sim";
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

test("物理预模拟从卡片外高空投进托盘，撞击滚停并精准命中目标点数", () => {
  const cases: { specs: DieSpec[]; expected: string[]; entrySide: 1 | -1 }[] = [
    { specs: [{ sides: 4, value: 3 }], expected: ["3"], entrySide: 1 },
    { specs: [{ sides: 6, value: 5 }], expected: ["5"], entrySide: 1 },
    { specs: [{ sides: 8, value: 7 }], expected: ["7"], entrySide: -1 },
    { specs: [{ sides: 10, value: 9 }], expected: ["9"], entrySide: 1 },
    { specs: [{ sides: 12, value: 11 }], expected: ["11"], entrySide: 1 },
    { specs: [{ sides: 20, value: 20 }], expected: ["20"], entrySide: 1 },
    {
      specs: [
        { sides: 10, digit: "tens", value: 78 },
        { sides: 10, digit: "units", value: 78 },
      ],
      expected: ["70", "8"],
      entrySide: 1,
    },
    {
      specs: [
        { sides: 6, value: 2 },
        { sides: 6, value: 6 },
        { sides: 6, value: 4 },
      ],
      expected: ["2", "6", "4"],
      entrySide: 1,
    },
  ];

  for (const { specs, expected, entrySide } of cases) {
    const tray = trayBoundsFor(440, 132, specs.length);
    const sim = simulateThrow(specs, tray, { entrySide, seed: 202604 });
    expect(sim.duration).toBeGreaterThan(0.5);
    expect(sim.impacts.some((impact) => impact.kind === "floor")).toBe(true);
    expect(sim.dice).toHaveLength(specs.length);

    sim.dice.forEach((die, idx) => {
      const spec = specs[idx]!;
      const firstVisible = die.frames.find((f) => f.visible)!;
      // 出手点在卡片/托盘外部的高空区域
      expect(firstVisible.pos[0] * entrySide).toBeGreaterThan(tray.halfX + 2);
      expect(firstVisible.pos[1]).toBeGreaterThan(3.5);
      // 落定后位于托盘内部，且无 NaN
      expect(Math.abs(die.finalPos[0])).toBeLessThanOrEqual(tray.halfX);
      expect(Math.abs(die.finalPos[2])).toBeLessThanOrEqual(tray.halfZ);
      expect(die.finalPos.every(Number.isFinite)).toBe(true);
      expect(die.finalQuat.every(Number.isFinite)).toBe(true);
      // 命中精确点数且各面不重复
      expect(die.labels[die.winFaceIndex]).toBe(expected[idx]);
      expect(new Set(die.labels).size).toBe(spec.sides);
      // 获胜面确实朝向桌面正上方（d4 为正对相机）
      const faces = rawMeshFor(spec.sides);
      const winNormal = rotateVecByQuat(faces[die.winFaceIndex]!.normal, die.finalQuat);
      if (spec.sides === 4) {
        expect(dot(winNormal, CAMERA_DIR)).toBeGreaterThan(0.5);
      } else {
        expect(winNormal[1]).toBeGreaterThan(0.95);
      }
      // 中间帧插值正常
      const mid = sampleDieFrame(die.frames, sim.fps, sim.duration * 0.5);
      expect(mid.pos.every(Number.isFinite)).toBe(true);
    });
  }
});

test("d4 与 d20 静态停稳时，结果面在相机视角下始终为主视角面而不被邻面反超", () => {
  for (const sides of [4, 20] as const) {
    const faces = rawMeshFor(sides);
    for (let winFaceIndex = 0; winFaceIndex < Math.min(4, faces.length); winFaceIndex++) {
      const quat = restQuatFor(sides, winFaceIndex, 0.08);
      const winFacing = dot(rotateVecByQuat(faces[winFaceIndex]!.normal, quat), CAMERA_DIR);
      for (let i = 0; i < faces.length; i++) {
        if (i === winFaceIndex) continue;
        const otherFacing = dot(rotateVecByQuat(faces[i]!.normal, quat), CAMERA_DIR);
        expect(winFacing).toBeGreaterThan(otherFacing);
      }
    }
  }
});

test("极简剪影手与投掷释放时间对齐：先握拢、释放后舒张并在半秒内退场", () => {
  const tray = trayBoundsFor(440, 132, 2);
  const sim = simulateThrow(
    [
      { sides: 20, value: 18 },
      { sides: 20, value: 7 },
    ],
    tray,
    { entrySide: 1, seed: 42, releaseDelay: HAND_RELEASE_DELAY_SEC },
  );
  expect(sim.releaseTime).toBe(HAND_RELEASE_DELAY_SEC);
  expect(sim.releaseOrigin[0]).toBeGreaterThan(tray.halfX + 2);

  const before = computeThrowHandPose({
    elapsedSec: 0.03,
    releaseTimeSec: sim.releaseTime,
    releaseScreenX: 600,
    releaseScreenY: 300,
    unitPx: tray.unitPx,
    entrySide: 1,
  });
  const after = computeThrowHandPose({
    elapsedSec: sim.releaseTime + 0.14,
    releaseTimeSec: sim.releaseTime,
    releaseScreenX: 600,
    releaseScreenY: 300,
    unitPx: tray.unitPx,
    entrySide: 1,
  });
  const gone = computeThrowHandPose({
    elapsedSec: sim.releaseTime + 0.5,
    releaseTimeSec: sim.releaseTime,
    releaseScreenX: 600,
    releaseScreenY: 300,
    unitPx: tray.unitPx,
    entrySide: 1,
  });

  expect(before).not.toBeNull();
  expect(after).not.toBeNull();
  expect(before!.open).toBeLessThan(0.2);
  expect(after!.open).toBeGreaterThan(0.9);
  expect(gone).toBeNull();
});
