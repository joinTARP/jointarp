import { expect, test } from "bun:test";

import { faceLabelsFor } from "./DiceTray";

test("d6 停稳时只在 front face 显示真实结果", () => {
  const labels = faceLabelsFor(6, 4, undefined, "settled", 1, 2, 6);

  expect(labels[2]).toBe("4");
  expect(labels.filter((label) => label === "4")).toHaveLength(1);
});
