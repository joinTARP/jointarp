import { test, mock } from "bun:test";
import { strict as assert } from "node:assert";

import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { ChatMessage } from "@jointarp/core/shared/game";
import {
  advanceTimersByTime,
  getTimerCount,
  useFakeTimers,
  useRealTimers,
} from "@jointarp/module/testing/async";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

mock.module("../../desktop-rpc", () => ({ desktopRpc: { game: {} }, desktopOrpc: {} }));
const { TooltipProvider } = await import("../../components/ui/tooltip");
const { chatTimeline } = await import("./chat-timeline");
const { MessageEntry } = await import("./ChatMessageEntry");
const { DiceCard } = await import("./DiceCard");
const { frameTextBuffer, streamTextPacer } = await import("./use-frame-text");

import type { GameClient } from "./game-client";
import { emptyRoomChat, RoomChatStore } from "./room-chat-store";

const frames = {
  request: (callback: (time: number) => void) => Number(setTimeout(() => callback(Date.now()), 16)),
  cancel: (id: number) => clearTimeout(id),
  now: () => Date.now(),
};

test("流式更新短间隔合并，持续追加不推迟刷新，也不人为拆开 Markdown 与字素", () => {
  useFakeTimers();
  try {
    const displayed: string[] = [];
    const buffer = frameTextBuffer((text) => displayed.push(text), frames);
    buffer.push("你看见");
    advanceTimersByTime(16);
    const first = "你看见**👩🏽‍🚀向你招手。**";
    buffer.push(first);
    advanceTimersByTime(16);
    assert.deepEqual(displayed, []);
    advanceTimersByTime(16);
    assert.deepEqual(displayed, [first]);
    const final = `${first}\n\n她指了指窗外，雨已经停了。`;
    buffer.push(final);
    advanceTimersByTime(48);
    assert.deepEqual(displayed, [first, final]);
    assert.equal(buffer.pending(), false);
    assert.equal(getTimerCount(), 0);
  } finally {
    useRealTimers();
  }
});

test("停止、正文修订和卸载取消旧尾部，恢复订阅仍能收完已接收的文字", () => {
  useFakeTimers();
  try {
    let displayed = "历史正文";
    const buffer = frameTextBuffer(
      (text) => {
        displayed = text;
      },
      frames,
      displayed,
    );
    buffer.push("历史正文追加的流式内容");
    advanceTimersByTime(32);
    buffer.flush("历史正文追加的流式内容");
    assert.equal(displayed, "历史正文追加的流式内容");
    assert.equal(getTimerCount(), 0);
    buffer.push("新一轮替换正文");
    assert.equal(displayed, "新一轮替换正文");
    buffer.push("新一轮替换正文继续追加");
    buffer.dispose();
    advanceTimersByTime(200);
    assert.equal(displayed, "新一轮替换正文");
    buffer.push("新一轮替换正文继续追加");
    advanceTimersByTime(176);
    assert.equal(displayed, "新一轮替换正文继续追加");
    assert.equal(getTimerCount(), 0);
  } finally {
    useRealTimers();
  }
});

test("自适应流式步进按字素连续推进，整块越过 emoji、双链与提及链接并在流结束时自然收尾", () => {
  useFakeTimers();
  try {
    const displayed: string[] = [];
    const pacer = streamTextPacer((text) => displayed.push(text), frames);
    const full = "火光**👩🏽‍🚀**照见[[地点/石廊]]与[@阿洛](#mention/c1)。";
    pacer.push("火光**👩🏽‍🚀**照见[[地点/", true);
    advanceTimersByTime(16 * 12);
    assert.ok(displayed.length >= 3, "应分帧平滑推进而非整段一次弹出");
    assert.ok(
      displayed.every((chunk) => !chunk.endsWith("[[地点/") && !chunk.includes("[[地点/")),
      "未闭合的资料双链在流式中不应露出半截标记",
    );
    pacer.push(full, false);
    advanceTimersByTime(16 * 20);
    assert.equal(displayed.at(-1), full);
    assert.equal(pacer.pending(), false);
    assert.equal(getTimerCount(), 0);
  } finally {
    useRealTimers();
  }
});

const player = (id: string, minute: number): Extract<ChatMessage, { kind: "player" }> => ({
  id,
  roomId: "room",
  sequence: minute,
  revision: 0,
  kind: "player",
  chatOnly: false,
  senderId: "player",
  nickname: "玩家",
  createdAt: new Date(Date.UTC(2026, 8, 30, 12, minute)).toISOString(),
  status: "complete",
  text: id,
});

const native = (text: string): AssistantMessage => ({
  role: "assistant",
  content: [{ type: "text", text }],
  api: "openai-responses",
  provider: "test",
  model: "test",
  timestamp: 1,
  stopReason: "stop",
  usage: {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  },
});

test("虚拟窗口外的前一条消息仍决定连续消息分组", () => {
  const messages = [player("first", 0), player("second", 1), player("third", 6)];
  const window = chatTimeline(messages).slice(1);
  assert.equal(window[0].grouped, true);
  assert.equal(window[1].grouped, false);
  assert.equal(
    chatTimeline([messages[0], { ...messages[1], nickname: "新昵称" }])[1].grouped,
    false,
  );
  assert.equal(
    chatTimeline([messages[0], { ...messages[1], senderId: "another" }])[1].grouped,
    false,
  );
  assert.equal(chatTimeline([messages[0], { ...messages[1], status: "failed" }])[1].grouped, false);
  assert.equal(chatTimeline([messages[1], messages[0]])[1].grouped, false);
  assert.equal(
    chatTimeline([messages[0], { ...messages[1], chatOnly: true }])[1].grouped,
    false,
    "行动切换为聊天时重新展示用途标签",
  );
  assert.equal(
    chatTimeline([{ ...messages[0], chatOnly: true }, messages[1]])[1].grouped,
    false,
    "聊天切换为行动时重新展示用途标签",
  );
  assert.equal(
    chatTimeline(messages.slice(0, 2).map((message) => ({ ...message, chatOnly: true })))[1]
      .grouped,
    true,
  );
});

test("只有自己的待提交行动显示改为聊天，转换后旗帜和操作入口一起消失", () => {
  const render = (message: Extract<ChatMessage, { kind: "player" }>, viewer = "player") =>
    renderToStaticMarkup(
      createElement(
        TooltipProvider,
        null,
        createElement(MessageEntry, {
          playerCharacterNames: new Set<string>(),
          playerCharacterPaths: new Set<string>(),
          message,
          currentPlayerId: viewer,
          grouped: false,
          speechOwner: "room",
          speechId: message.id,
          speechEnabled: false,
          onOpenCharacterCard: () => {},
          onQuickMention: () => {},
          onConvertToChat: () => {},
          resolveNpcPortrait: () => undefined,
        }),
      ),
    );
  const pending = { ...player("pending", 0), pendingAgent: true };
  assert.match(render(pending), /改为聊天/);
  assert.match(render(pending), /aria-label="行动"/);
  assert.doesNotMatch(render(pending, "other"), /改为聊天/);
  assert.doesNotMatch(render({ ...pending, pendingAgent: undefined }), /改为聊天/);
  assert.doesNotMatch(
    render({ ...pending, pendingAgent: undefined, chatOnly: true }),
    /改为聊天|aria-label="行动"/,
  );
});

test("连续预写旁白从播放开始就合并头像，完成与追加下一条不改变已有分组", () => {
  const scripted = (id: string, minute: number): Extract<ChatMessage, { kind: "scripted" }> => ({
    ...player(id, minute),
    kind: "scripted",
    senderId: "agent",
    nickname: "主持人",
    text: id,
  });
  const first = scripted("first", 0);
  const next = scripted("second", 1);
  const playing = chatTimeline([first, { ...next, status: "running" }]);
  const finished = chatTimeline([first, next]);
  assert.equal(playing[1].grouped, true, "第二条播放时不先挂载一个会在完成后消失的头像");
  assert.deepEqual(
    playing.map(({ key, grouped }) => ({ key, grouped })),
    finished.map(({ key, grouped }) => ({ key, grouped })),
  );
  const appended = chatTimeline([first, next, { ...scripted("third", 2), status: "running" }]);
  assert.deepEqual(
    appended.map((entry) => entry.grouped),
    [false, true, true],
  );
  assert.deepEqual(appended.slice(0, 2), finished);

  const npc = { ...next, nickname: "卫兵", speakerPath: "人物/卫兵.json" };
  assert.equal(chatTimeline([first, npc])[1].grouped, false, "旁白切换到 NPC 时展示头像");
  assert.equal(chatTimeline([npc, { ...npc, id: "npc-next", status: "running" }])[1].grouped, true);
  assert.equal(
    chatTimeline([npc, { ...npc, id: "other", speakerPath: "人物/另一名卫兵.json" }])[1].grouped,
    false,
    "同名但不同人物不共用头像",
  );
  assert.equal(chatTimeline([first, { ...next, status: "failed" }])[1].grouped, false);
});

test("开场初始化显示普通主持消息，完成后隐藏；队友内部思考与准备卡不占行", () => {
  const hidden: ChatMessage = {
    ...player("internal", 0),
    kind: "assistant",
    internal: true,
    agentMessages: [],
  };
  const ready: ChatMessage = {
    ...player("ready", 0),
    kind: "card",
    card: { type: "ready", players: [] },
  };
  assert.deepEqual(
    chatTimeline([
      ready,
      hidden,
      { ...hidden, id: "thinking", status: "running" },
      { ...hidden, id: "companion-thinking", companionId: "companion", status: "running" },
      { ...hidden, id: "failed", status: "failed" },
      player("visible", 1),
    ]).map((entry) => entry.key),
    ["thinking", "failed", "visible"],
  );
});

test("AI 队友沉默和后台思考回合不在聊天时间线中显示，仅展示实际发言回合", () => {
  const thinking: ChatMessage = {
    ...player("thinking", 0),
    kind: "assistant",
    companionId: "companion",
    internal: true,
    status: "running",
    agentMessages: [],
  };
  const silent: ChatMessage = { ...thinking, id: "silent", status: "complete" };
  const spoken: ChatMessage = { ...silent, id: "spoken", internal: false };
  const messages = [thinking, silent, spoken];
  const entries = chatTimeline(messages);
  assert.deepEqual(
    entries.map((entry) => entry.key),
    ["spoken"],
  );
  assert.deepEqual(
    entries.map((entry) => entry.detailsMessage),
    [spoken],
  );
});

test("流式更新复用历史行，修订、隐藏和插入后与完整时间线一致", () => {
  const store = new RoomChatStore({} as GameClient, "room");
  const assistant: ChatMessage = {
    ...player("host", 3),
    kind: "assistant",
    status: "running",
    attemptId: "a",
    agentMessages: [native("开场")],
  };
  const first = player("first", 1);
  const next = player("next", 2);
  store.initialize({ ...emptyRoomChat(), messages: [first, next, assistant] });
  const before = store.getSnapshot();
  const event = {
    type: "agent" as const,
    cursor: 1,
    messageId: assistant.id,
    attemptId: "a",
    revision: 1,
    events: [{ type: "text_delta" as const, messageIndex: 0, contentIndex: 0, delta: "继续" }],
  };
  store.applyEvent(event);
  const streamed = store.getSnapshot();
  assert.equal(streamed.timeline[0], before.timeline[0]);
  assert.equal(streamed.timeline[1], before.timeline[1]);
  assert.notEqual(streamed.timeline[2], before.timeline[2]);
  assert.equal(before.timeline[2].message, assistant);
  assert.deepEqual(streamed.timeline, chatTimeline(streamed.messages));
  store.applyEvent(event);
  assert.equal(store.getSnapshot(), streamed);
  assert.throws(() => store.applyEvent({ ...event, revision: 3 }), /同步/);
  assert.equal(store.getSnapshot(), streamed);

  function accept(message: ChatMessage) {
    store.acceptMessage(message);
    const snapshot = store.getSnapshot();
    assert.deepEqual(snapshot.timeline, chatTimeline(snapshot.messages));
    return snapshot;
  }
  const appended = accept(player("later", 4));
  assert.equal(appended.timeline[2], streamed.timeline[2]);
  const revised = accept({ ...first, revision: 1, nickname: "新昵称" });
  assert.equal(revised.timeline[1].grouped, false);
  assert.equal(revised.timeline[3], appended.timeline[3]);
  assert.equal(
    accept({ ...assistant, revision: 2, internal: true, status: "complete" }).timeline.length,
    3,
  );
  accept({ ...assistant, revision: 3, status: "complete" });
  accept(player("older", 0));
  accept({ ...next, revision: 1, sequence: 6, pendingAgent: true });
  const moved = accept({ ...next, revision: 2, sequence: 6, pendingAgent: false });
  assert.equal(moved.messages.at(-1)?.id, next.id);
  assert.deepEqual(moved.pendingMessageIds, []);
  store.reset();
  assert.throws(() => store.applyEvent(event), /快照/);
  assert.equal(accept(first).timeline.length, 1);
});

test("检定切分的叙述只在首段显示完整推理，前插历史保留消息键，旧回合骰子独立保留", () => {
  const assistant: ChatMessage = {
    ...player("assistant", 1),
    kind: "assistant",
    attemptId: "attempt",
    agentMessages: [native("请进行检定"), native("你发现了入口")],
  };
  const dice: ChatMessage = {
    ...player("dice", 2),
    kind: "dice",
    dice: {
      expression: "1d20",
      reason: "察觉",
      deadline: 0,
      rolls: [18],
      total: 18,
      sourceMessageId: assistant.id,
      sourceAttemptId: assistant.attemptId,
      afterMessageIndex: 0,
    },
  };
  const store = new RoomChatStore({} as GameClient, "room");
  for (const message of [
    player("older", 0),
    assistant,
    dice,
    { ...assistant, revision: 1, agentMessages: [native("请进行检定"), native("入口打开")] },
    { ...assistant, revision: 2, attemptId: "retry" },
    { ...dice, revision: 1, dice: { ...dice.dice, sourceAttemptId: "retry" } },
  ]) {
    store.acceptMessage(message);
    const { timeline, messages } = store.getSnapshot();
    assert.deepEqual(timeline, chatTimeline(messages));
  }
  const entries = chatTimeline([assistant, dice]);
  const beforeDice = chatTimeline([
    { ...assistant, agentMessages: assistant.agentMessages.slice(0, 1) },
  ]);
  assert.equal(entries[0].key, beforeDice[0].key, "检定卡到来不重建已经显示的正文");
  assert.deepEqual(
    entries.map((entry) => entry.message.kind),
    ["assistant", "dice", "assistant"],
  );
  assert.equal(entries[0].detailsMessage, assistant);
  assert.equal(entries[2].detailsMessage, undefined);
  assert.equal(new Set(entries.map((entry) => entry.key)).size, 3);
  assert.deepEqual(
    chatTimeline([player("older", 0), assistant, dice])
      .slice(1)
      .map((entry) => entry.key),
    entries.map((entry) => entry.key),
  );
  assert.deepEqual(
    chatTimeline([{ ...assistant, attemptId: "new-attempt" }, dice]).map(
      (entry) => entry.message.kind,
    ),
    ["assistant", "dice"],
  );
  const nextDice: ChatMessage = {
    ...dice,
    id: "next-dice",
    dice: { ...dice.dice, afterMessageIndex: 1 },
  };
  const continued = chatTimeline([
    { ...assistant, agentMessages: [...assistant.agentMessages, native("下一次检定后继续")] },
    dice,
    nextDice,
  ]);
  assert.equal(continued[2].key, entries[2].key, "后续检定不重建先前的续写分段");
  assert.equal(new Set(continued.map((entry) => entry.key)).size, continued.length);
});

test("未完成检定失败后保留失败卡，主持终止状态与重试回合仍可见", () => {
  const assistant: Extract<ChatMessage, { kind: "assistant" }> = {
    ...player("assistant", 1),
    kind: "assistant",
    attemptId: "attempt",
    status: "running",
    agentMessages: [native("请进行检定")],
  };
  const dice: Extract<ChatMessage, { kind: "dice" }> = {
    ...player("dice", 2),
    kind: "dice",
    status: "failed",
    error: "主持已终止，本次掷骰未完成。",
    dice: {
      expression: "1d20",
      reason: "察觉",
      deadline: Date.now() + 30_000,
      sourceMessageId: assistant.id,
      sourceAttemptId: assistant.attemptId,
      afterMessageIndex: 0,
    },
  };
  for (const status of ["running", "failed"] as const) {
    const entries = chatTimeline([{ ...assistant, status }, dice]);
    assert.deepEqual(
      entries.map((entry) => entry.key),
      ["assistant", "dice", "assistant:1"],
    );
    assert.equal(entries[1].message, dice);
    assert.equal(entries[2].message.status, status);
  }
  assert.deepEqual(
    chatTimeline([{ ...assistant, attemptId: "retry" }, dice]).map((entry) => entry.key),
    ["assistant", "dice"],
  );
});

test("失败骰子不显示点数、倒计时或可操作按钮，完成结果仍保留", () => {
  const dice: Extract<ChatMessage, { kind: "dice" }> = {
    ...player("dice", 1),
    kind: "dice",
    status: "failed",
    error: "主持已终止，本次掷骰未完成。",
    dice: {
      expression: "1d20",
      reason: "察觉",
      deadline: Date.now() + 30_000,
      targetPlayerId: "player",
    },
  };
  const render = (message: typeof dice) =>
    renderToStaticMarkup(
      createElement(DiceCard, {
        message,
        player: { id: "player", nickname: "玩家" },
        client: {} as GameClient,
      }),
    );
  const failed = render(dice);
  assert.ok(failed.includes("掷骰失败"));
  assert.ok(failed.includes(dice.error!));
  for (const hidden of ["undefined", "自动掷骰", "掷骰结果", "<button"])
    assert.ok(!failed.includes(hidden));
  const completed = render({
    ...dice,
    status: "complete",
    error: undefined,
    dice: { ...dice.dice, rolls: [18], total: 18 },
  });
  assert.ok(completed.includes("掷骰结果"));
  assert.ok(completed.includes("1d20 = 18"));
  const percentile = render({
    ...dice,
    status: "complete",
    error: undefined,
    dice: { ...dice.dice, expression: "1d100", rolls: [72], total: 72 },
  });
  assert.ok(percentile.includes("70 + 2 = 72"));
  const percentile100 = render({
    ...dice,
    status: "complete",
    error: undefined,
    dice: { ...dice.dice, expression: "1d100", rolls: [100], total: 100 },
  });
  assert.ok(percentile100.includes("00 + 0 = 100"));
});

test("队友流式实时分段展开、提前展示行动蓝旗，并保持终态权威字段", () => {
  const companion = (
    text: string,
    overrides: Partial<Extract<ChatMessage, { kind: "assistant" }>> = {},
  ): Extract<ChatMessage, { kind: "assistant" }> => ({
    ...player("companion-msg", 1),
    kind: "assistant",
    senderId: "companion",
    companionId: "companion",
    nickname: "向导",
    chatOnly: undefined,
    status: "running",
    agentMessages: [native(text)],
    ...overrides,
  });
  const render = (
    message: Extract<ChatMessage, { kind: "assistant" }>,
    mentionTargetIds?: ReadonlySet<string>,
  ) =>
    renderToStaticMarkup(
      createElement(
        TooltipProvider,
        null,
        createElement(MessageEntry, {
          playerCharacterNames: new Set<string>(),
          playerCharacterPaths: new Set<string>(),
          message,
          grouped: false,
          speechOwner: "room",
          speechId: message.id,
          speechEnabled: false,
          onOpenCharacterCard: () => {},
          onQuickMention: () => {},
          mentionTargetIds,
          resolveNpcPortrait: () => undefined,
        }),
      ),
    );

  // 1. 仅输出 <message action> 时，运行态即渲染行动蓝旗
  const actionOnly = render(companion("<message action>\n推开石门\n"));
  assert.equal((actionOnly.match(/<article\b/g) ?? []).length, 1);
  assert.equal((actionOnly.match(/aria-label="行动"/g) ?? []).length, 1);
  assert.ok(actionOnly.includes("推开石门"));

  // 2. 同时输出 <message chat> 与 <message action> 时，运行态即展开为两条独立气泡（上无蓝旗、下有蓝旗）
  const split = render(
    companion("<message chat>\n我来开路。\n</message>\n<message action>\n推开石门"),
  );
  const articles = split.split("<article").slice(1);
  assert.equal(articles.length, 2);
  assert.ok(articles[0].includes("我来开路。"));
  assert.doesNotMatch(articles[0], /aria-label="行动"/);
  assert.ok(articles[1].includes("推开石门"));
  assert.match(articles[1], /aria-label="行动"/);

  // 3. 含点名的 <message action> 在流式态降级为聊天，不误显蓝旗
  const mentioned = render(companion("<message action>\n[@主持](#mention/agent) 这道门有锁吗？"));
  assert.equal((mentioned.match(/<article\b/g) ?? []).length, 1);
  assert.doesNotMatch(mentioned, /aria-label="行动"/);
  assert.ok(mentioned.includes("这道门有锁吗？"));

  // 传入 mentionTargetIds 时，仅合法目标 ID 触发降级，未知/伪造 ID 保持行动
  const fakeMention = render(
    companion("<message action>\n[@未知](#mention/fake-id) 推开石门"),
    new Set(["agent"]),
  );
  assert.match(fakeMention, /aria-label="行动"/);
  const knownMention = render(
    companion("<message action>\n[@主持](#mention/agent) 这道门有锁吗？"),
    new Set(["agent"]),
  );
  assert.doesNotMatch(knownMention, /aria-label="行动"/);

  // 4. 刚吐出 <message action> 标签但正文仍为空时不闪出空白行动气泡
  const emptyAction = render(companion("<message action>\n"));
  assert.equal((emptyAction.match(/<article\b/g) ?? []).length, 1);
  assert.doesNotMatch(emptyAction, /aria-label="行动"/);
  assert.ok(emptyAction.includes("正在思考"));

  const chatThenEmptyAction = render(
    companion("<message chat>\n先等一下。\n</message>\n<message action>\n   \n"),
  );
  assert.equal((chatThenEmptyAction.match(/<article\b/g) ?? []).length, 1);
  assert.doesNotMatch(chatThenEmptyAction, /aria-label="行动"/);
  assert.ok(chatThenEmptyAction.includes("先等一下。"));

  // 5. 结束后已保存为 chatOnly: true（如撤回行动）的消息保持按权威字段渲染
  const withdrawn = render(
    companion("<message action>\n推开石门\n</message>", {
      status: "complete",
      chatOnly: true,
    }),
  );
  assert.equal((withdrawn.match(/<article\b/g) ?? []).length, 1);
  assert.doesNotMatch(withdrawn, /aria-label="行动"/);
  assert.ok(withdrawn.includes("推开石门"));
});

test("掷骰倒计时进度条在超长超时或已超时时正确钳制到 [0, 1]", () => {
  const makeDice = (offsetMs: number): Extract<ChatMessage, { kind: "dice" }> => ({
    ...player("dice-progress", 1),
    kind: "dice",
    status: "running",
    dice: {
      expression: "1d20",
      reason: "潜行",
      deadline: Date.now() + offsetMs,
      targetPlayerId: "player",
    },
  });
  const longHtml = renderToStaticMarkup(
    createElement(DiceCard, {
      message: makeDice(90_000),
      player: { id: "player", nickname: "玩家" },
      client: {} as GameClient,
    }),
  );
  assert.ok(longHtml.includes("秒后自动掷骰"));
  assert.ok(!longHtml.includes("scaleX(3"));
  assert.ok(!longHtml.includes("scaleX(2"));

  const expiredHtml = renderToStaticMarkup(
    createElement(DiceCard, {
      message: makeDice(-5_000),
      player: { id: "player", nickname: "玩家" },
      client: {} as GameClient,
    }),
  );
  assert.ok(expiredHtml.includes("正在结算…"));
});
