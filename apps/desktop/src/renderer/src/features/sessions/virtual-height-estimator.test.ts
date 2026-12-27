import { test } from "bun:test";
import { strict as assert } from "node:assert";

import type { ChatTimelineEntry } from "./chat-timeline";
import { VirtualHeightEstimator } from "./virtual-height-estimator";

function entry(kind: "message" | "card" | "dice", grouped = false) {
  return {
    kind: "message",
    key: `${kind}-${grouped}`,
    grouped,
    message: { kind },
  } as ChatTimelineEntry;
}

test("按消息类别从默认高度开始估算", () => {
  const estimator = new VirtualHeightEstimator();
  assert.equal(estimator.estimate(entry("message")), 120);
  assert.equal(estimator.estimate(entry("message", true)), 40);
  assert.equal(estimator.estimate(entry("card")), 320);
  assert.equal(estimator.estimate(entry("dice")), 240);
  assert.equal(
    estimator.estimate({ kind: "stream", key: "stream", grouped: false } as ChatTimelineEntry),
    120,
  );
  assert.equal(
    estimator.estimate({ kind: "stream", key: "stream-g", grouped: true } as ChatTimelineEntry),
    40,
  );
  assert.equal(
    estimator.estimate({ kind: "run", key: "run", grouped: false } as ChatTimelineEntry),
    120,
  );
});

test("使用最近测量值的中位数，避免单个异常值污染估算", () => {
  const estimator = new VirtualHeightEstimator();
  const text = entry("message");
  estimator.record(text, 200);
  estimator.record(text, 220);
  assert.equal(estimator.estimate(text), 210);
  estimator.record(text, 900);
  assert.equal(estimator.estimate(text), 220);
});

test("测量值按类别隔离并限制在安全范围内", () => {
  const estimator = new VirtualHeightEstimator();
  const text = entry("message");
  estimator.record(text, 1);
  assert.equal(estimator.estimate(text), 48);
  estimator.record(entry("card"), 5000);
  assert.equal(estimator.estimate(entry("card")), 1200);
  assert.equal(estimator.estimate(entry("dice")), 240);
});

test("只保留有限数量的近期样本", () => {
  const estimator = new VirtualHeightEstimator();
  const text = entry("message");
  for (let i = 0; i < 31; i++) estimator.record(text, 100);
  estimator.record(text, 300);
  assert.equal(estimator.estimate(text), 100);
});
