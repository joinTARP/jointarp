import { test } from "bun:test";
import { strict as assert } from "node:assert";

import type { ChatMessage } from "@jointarp/core/shared/game";

import { AutomaticSpeechTracker, speechText, splitSpeechText } from "./speech-text";
import { ttsTextLimit } from "./tts";

const messageBase = (id: string) => ({
  id,
  roomId: "room",
  sequence: 1,
  revision: 0,
  createdAt: "2026-09-29",
  status: "complete" as const,
});

const scripted = (
  id: string,
  status: "running" | "complete" = "complete",
): Extract<ChatMessage, { kind: "scripted" }> => ({
  ...messageBase(id),
  status,
  kind: "scripted",
  text: "故事开始了。",
  senderId: "agent",
  nickname: "主持人",
});

test("自动朗读跳过历史和重放，允许进入房间时仍在生成的消息在完成后播报", () => {
  const tracker = new AutomaticSpeechTracker();
  tracker.seed([scripted("old"), scripted("running", "running")]);
  assert.equal(tracker.takeParts(scripted("old")), undefined);
  assert.equal(tracker.takeParts(scripted("running", "running")), undefined);
  assert.equal(
    tracker
      .takeParts(scripted("running"))
      ?.map((part) => part.text)
      .join(""),
    "故事开始了。",
  );
  assert.equal(tracker.takeParts(scripted("running")), undefined);
  assert.equal(
    tracker
      .takeParts(scripted("new"))
      ?.map((part) => part.text)
      .join(""),
    "故事开始了。",
  );
  const player: ChatMessage = {
    ...messageBase("player"),
    kind: "message",
    author: { kind: "player", id: "player", label: "玩家" },
    text: "故事开始了。",
    intent: "chat",
    mentions: [],
  };
  assert.equal(tracker.takeParts(player), undefined);
});

test("清理展示标记、代码和图片，仅朗读正文；分块不损坏中文与代理对", () => {
  assert.equal(
    speechText(
      "# **酒馆**\n<action>推开门。</action>\n[看这里](https://example.com)\n![配图](图片/图.png)\n```js\nsecret()\n```",
    ),
    "酒馆\n推开门。\n看这里",
  );
  assert.equal(speechText("前往[[地点/营地.json]]。"), "前往营地。");
  const text = "一".repeat(800) + "。" + "二".repeat(400) + "！";
  const chunks = splitSpeechText(text);
  assert.equal(chunks.length, 2);
  assert.equal(chunks.join(""), text);
  const emoji = "🐉".repeat(1200);
  const long = splitSpeechText(emoji);
  assert.equal(long.join(""), emoji);
  assert.ok(
    long.every((chunk) => chunk.length <= ttsTextLimit && !/[\uD800-\uDBFF]$/u.test(chunk)),
  );
  assert.deepEqual(splitSpeechText("  \n "), []);
});

test("分别朗读主持、NPC 与队友的公开消息，跳过骰子与卡片", () => {
  const dice: Extract<ChatMessage, { kind: "dice" }> = {
    ...messageBase("dice"),
    kind: "dice",
    senderId: "agent",
    nickname: "主持人",
    dice: {
      expression: "1d20",
      reason: "察觉",
      deadline: 0,
      rolls: [12],
      total: 12,
      sourceRunId: "run-1",
    },
  };
  const tracker = new AutomaticSpeechTracker();
  assert.equal(tracker.takeParts(dice), undefined);

  const utterances = [
    { author: { kind: "host", id: "agent", label: "主持人" }, text: "门打开了。" },
    {
      author: { kind: "npc", id: "角色/老板娘", label: "老板娘", path: "角色/老板娘" },
      text: "**欢迎光临。**",
    },
    { author: { kind: "companion", id: "guide", label: "向导" }, text: "我来开路。" },
  ] as const;
  const parts = utterances.flatMap(({ author, text }, index) => {
    const message: ChatMessage = {
      ...messageBase(`speech-${index}`),
      sequence: index + 2,
      kind: "message",
      author,
      text,
      intent: "chat",
      mentions: [],
      sourceRunId: "run-1",
    };
    const speech = tracker.takeParts(message);
    assert.equal(tracker.takeParts(message), undefined);
    return speech ?? [];
  });
  assert.deepEqual(
    parts.map((part) => [part.speaker.kind, part.speaker.id, part.text]),
    [
      ["host", "", "门打开了。"],
      ["npc", "角色/老板娘", "欢迎光临。"],
      ["companion", "guide", "我来开路。"],
    ],
  );
});
