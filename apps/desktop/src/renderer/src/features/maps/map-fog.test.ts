import { expect, test } from "bun:test";

import type { MapResource, MapView } from "@jointarp/core/shared/map";
import {
  createExploration,
  encodeExploration,
  explorationGrid,
  markExplored,
} from "@jointarp/module/map-geometry";

import { createFogLayers, fogColor, paintExploration, paintSquareGrid } from "./map-fog";

test("探索遮罩不覆盖相邻未知格，并裁掉底图之外的末行末列", () => {
  const bounds = { width: 105, height: 65 };
  const grid = explorationGrid({
    ...bounds,
    grid: { type: "square", size: 40, distance: 1, unit: "米", diagonal: "equal", offset: [0, 0] },
  });
  const bits = createExploration(grid);
  markExplored(bits, grid, [
    [0, 0],
    [40, 0],
    [40, 40],
    [0, 40],
  ]);
  markExplored(bits, grid, [
    [80, 40],
    [120, 40],
    [120, 80],
    [80, 80],
  ]);
  const rectangles: number[][] = [];
  paintExploration(
    {
      fillRect: (...args) => {
        rectangles.push(args);
      },
    },
    bits,
    grid,
    bounds,
  );
  const painted = (x: number, y: number) =>
    rectangles.some(
      ([left, top, width, height]) =>
        x >= left! && x < left! + width! && y >= top! && y < top! + height!,
    );
  expect(painted(39.99, 10)).toBe(true);
  expect(painted(40.01, 10)).toBe(false);
  expect(painted(79.99, 50)).toBe(false);
  expect(painted(104.99, 64.99)).toBe(true);
  expect(painted(105.01, 50)).toBe(false);
  expect(painted(90, 65.01)).toBe(false);
});

test("paintSquareGrid 按偏移和比例绘制方格线，并跳过过密、无网格或概览地图", () => {
  const makeContext = () => {
    const lines: [number, number, number, number][] = [];
    let current: [number, number] | undefined;
    let stroked = 0;
    return {
      lines,
      get stroked() {
        return stroked;
      },
      globalCompositeOperation: "source-over" as GlobalCompositeOperation,
      strokeStyle: "",
      lineWidth: 0,
      beginPath() {
        lines.length = 0;
      },
      moveTo(x: number, y: number) {
        current = [x, y];
      },
      lineTo(x: number, y: number) {
        if (current) lines.push([current[0], current[1], x, y]);
      },
      stroke() {
        stroked++;
      },
    };
  };

  const scene = {
    type: "scene" as const,
    width: 120,
    height: 100,
    grid: {
      type: "square" as const,
      size: 40,
      distance: 5,
      unit: "尺",
      diagonal: "equal" as const,
      offset: [-10, 50] as [number, number],
    },
  };
  const ctx = makeContext();
  paintSquareGrid(ctx, scene, 0.5, "rgba(255, 255, 255, 0.16)");
  expect(ctx.globalCompositeOperation).toBe("source-atop");
  expect(ctx.strokeStyle).toBe("rgba(255, 255, 255, 0.16)");
  expect(ctx.lineWidth).toBe(2);
  expect(ctx.stroked).toBe(1);
  // offset [-10, 50] mod 40 => startX=30, startY=10
  expect(ctx.lines).toEqual([
    [30, 0, 30, 100],
    [70, 0, 70, 100],
    [110, 0, 110, 100],
    [0, 10, 120, 10],
    [0, 50, 120, 50],
    [0, 90, 120, 90],
  ]);

  // 缩略后单格小于 8 像素 => 跳过。
  const dense = makeContext();
  paintSquareGrid(dense, scene, 0.1, "rgba(255, 255, 255, 0.16)");
  expect(dense.stroked).toBe(0);

  // 概览地图与无网格场景 => 跳过。
  const overview = makeContext();
  paintSquareGrid(overview, { ...scene, type: "overview" }, 1, "rgba(255, 255, 255, 0.16)");
  expect(overview.stroked).toBe(0);
  const gridless = makeContext();
  paintSquareGrid(
    gridless,
    { ...scene, grid: { type: "none", pixelsPerUnit: 50, unit: "米" } },
    1,
    "rgba(255, 255, 255, 0.16)",
  );
  expect(gridless.stroked).toBe(0);
});

test("createFogLayers 仅在已探索与可见底图上叠加网格线，不污染未知黑雾", () => {
  type Op = string;
  const recordCanvas = () => {
    const ops: Op[] = [];
    const context = {
      globalCompositeOperation: "source-over" as GlobalCompositeOperation,
      fillStyle: "",
      strokeStyle: "",
      lineWidth: 0,
      filter: "none",
      scale() {},
      fillRect() {
        ops.push(`fillRect:${context.globalCompositeOperation}:${context.fillStyle}`);
      },
      clearRect() {
        ops.push("clearRect");
      },
      drawImage() {
        ops.push(`drawImage:${context.globalCompositeOperation}`);
      },
      beginPath() {},
      moveTo() {},
      lineTo() {},
      closePath() {},
      fill() {
        ops.push(`fill:${context.globalCompositeOperation}`);
      },
      stroke() {
        ops.push(`stroke:${context.globalCompositeOperation}:${context.strokeStyle}`);
      },
    };
    return {
      ops,
      canvas: {
        width: 0,
        height: 0,
        getContext: () => context,
      },
    };
  };

  const canvases: ReturnType<typeof recordCanvas>[] = [];
  const originalDocument = globalThis.document;
  (globalThis as unknown as { document: unknown }).document = {
    createElement: () => {
      const entry = recordCanvas();
      canvases.push(entry);
      return entry.canvas;
    },
  };
  try {
    const resource: MapResource = {
      id: "test",
      name: "测试",
      type: "scene",
      path: "maps/test.json",
      image: "test.png",
      width: 200,
      height: 100,
      grid: {
        type: "square",
        size: 50,
        distance: 5,
        unit: "尺",
        diagonal: "equal",
        offset: [0, 0],
      },
      walls: [],
    };
    const grid = explorationGrid(resource);
    const bits = createExploration(grid);
    markExplored(bits, grid, [
      [0, 0],
      [100, 0],
      [100, 100],
      [0, 100],
    ]);
    const view: MapView = {
      id: "test",
      type: "scene",
      explored: encodeExploration(bits),
      visible: [
        [
          [0, 0],
          [50, 0],
          [50, 100],
          [0, 100],
        ],
      ],
      barriers: [],
      doors: [],
      tokens: [],
      locations: [],
    };
    const fakeImage = {} as HTMLImageElement;
    createFogLayers(resource, view, fakeImage);

    const [memory, visible] = canvases;
    expect(memory?.ops.slice(-3)).toEqual([
      "drawImage:source-in",
      "stroke:source-atop:rgba(255, 255, 255, 0.08)",
      `fillRect:destination-over:${fogColor}`,
    ]);
    expect(memory?.ops.slice(0, -3).every((op) => op === "fillRect:source-over:white")).toBe(true);
    expect(memory?.ops.length).toBeGreaterThan(3);
    expect(visible?.ops).toEqual([
      "fill:source-over",
      "drawImage:source-in",
      "stroke:source-atop:rgba(255, 255, 255, 0.16)",
    ]);

    // 无底图时不画网格线。
    canvases.length = 0;
    createFogLayers(resource, view, undefined);
    expect(canvases[0]?.ops.some((op) => op.startsWith("stroke:"))).toBe(false);
    expect(canvases[1]?.ops.some((op) => op.startsWith("stroke:"))).toBe(false);
  } finally {
    (globalThis as unknown as { document: unknown }).document = originalDocument;
  }
});
