import { test, mock } from "bun:test";
import { strict as assert } from "node:assert";

import type { AssistantMessage } from "@earendil-works/pi-ai";
import { chatText } from "@jointarp/core/shared/agent-message";
import type {
  AgentRun,
  ChatMessage,
  PublicMessage,
  StreamingMessage,
} from "@jointarp/core/shared/game";
import {
  advanceTimersByTime,
  getTimerCount,
  useFakeTimers,
  useRealTimers,
} from "@jointarp/module/testing/async";
import { createElement, type ComponentProps } from "react";
import { renderToStaticMarkup } from "react-dom/server";

mock.module("../../desktop-rpc", () => ({ desktopRpc: { game: {} }, desktopOrpc: {} }));
const { TooltipProvider } = await import("../../components/ui/tooltip");
const { chatTimeline, marksChatUnread } = await import("./chat-timeline");
const { MessageEntry } = await import("./ChatMessageEntry");
const { DiceCard } = await import("./DiceCard");
const { streamTextPacer } = await import("./use-frame-text");

import type { GameClient } from "./game-client";
import { emptyRoomChat, RoomChatStore } from "./room-chat-store";

const frames = {
  request: (callback: (time: number) => void) => Number(setTimeout(() => callback(Date.now()), 16)),
  cancel: (id: number) => clearTimeout(id),
  now: () => Date.now(),
};

test("自适应流式步进按字素连续推进，整块越过 emoji、双链与提及链接，修订和卸载取消旧尾部", () => {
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

    // 修订替换正文立即刷新，卸载后停止推进旧尾部
    pacer.push("新一轮替换正文", true);
    assert.equal(displayed.at(-1), "新一轮替换正文");
    pacer.push("新一轮替换正文继续追加", true);
    pacer.dispose();
    advanceTimersByTime(200);
    assert.equal(displayed.at(-1), "新一轮替换正文");
    assert.equal(getTimerCount(), 0);
  } finally {
    useRealTimers();
  }
});

const messageBase = (id: string, minute: number) => ({
  id,
  roomId: "room",
  sequence: minute,
  revision: 0,
  createdAt: new Date(Date.UTC(2026, 8, 30, 12, minute)).toISOString(),
  status: "complete" as const,
});

const player = (id: string, minute: number): PublicMessage => ({
  ...messageBase(id, minute),
  kind: "message",
  author: { kind: "player", id: "player", label: "玩家" },
  text: id,
  intent: "action",
  mentions: [],
});

const playerChat = (message: PublicMessage): PublicMessage => ({
  ...message,
  intent: "chat",
});

const usage: AssistantMessage["usage"] = {
  input: 12,
  output: 3,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 15,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

const native: AssistantMessage = {
  role: "assistant",
  content: [],
  api: "openai-responses",
  provider: "test",
  model: "test",
  timestamp: 1,
  stopReason: "stop",
  usage,
};

const runBase = (id: string, minute: number, anchorSequence = minute): AgentRun => ({
  ...messageBase(id, minute),
  anchorSequence,
  senderId: "agent",
  nickname: "主持人",
  agentMessages: [],
});

const hostMessage = (id: string, minute: number, text: string): PublicMessage => ({
  ...messageBase(id, minute),
  kind: "message",
  author: { kind: "host", id: "agent", label: "主持人" },
  text,
  intent: "chat",
  mentions: [],
});

const streamBase = (
  id: string,
  sourceRunId: string,
  minute: number,
  text: string,
  author: StreamingMessage["author"] = { kind: "host", id: "agent", label: "主持人" },
): StreamingMessage => ({
  id,
  roomId: "room",
  runId: sourceRunId,
  sourceRunId,
  author,
  text,
  intent: "chat",
  createdAt: new Date(Date.UTC(2026, 8, 30, 12, minute)).toISOString(),
});

test("虚拟窗口按前一条消息分组，身份、用途和时间边界变化时拆组", () => {
  const first = player("first", 0);
  const next = player("second", 1);
  const visible = chatTimeline([first, next, player("third", 6)]).slice(1);
  assert.deepEqual(
    visible.map((entry) => entry.grouped),
    [true, false],
  );
  const grouped = (a: PublicMessage, b: PublicMessage) => chatTimeline([a, b])[1]!.grouped;
  for (const change of [{ label: "新昵称" }, { id: "another" }]) {
    assert.equal(grouped(first, { ...next, author: { ...next.author, ...change } }), false);
  }
  assert.equal(grouped(next, first), false);
  assert.equal(grouped(first, playerChat(next)), false);
  assert.equal(grouped(playerChat(first), next), false);
  assert.equal(grouped(playerChat(first), playerChat(next)), true);

  // 主持与同运行第二条消息（及流式草稿）连续分组，不因落盘跳变
  const run: AgentRun = { ...runBase("host-run", 1, 0), status: "running", attemptId: "a" };
  const h1: PublicMessage = { ...hostMessage("h1", 1, "第一段"), sourceRunId: run.id };
  const h2Stream = streamBase("h2", run.id, 2, "第二段");
  const h2Message: PublicMessage = { ...hostMessage("h2", 2, "第二段"), sourceRunId: run.id };
  const streamingEntries = chatTimeline([h1], [run], [h2Stream]);
  const committedEntries = chatTimeline(
    [h1, h2Message],
    [{ ...run, status: "complete", internal: true }],
  );
  assert.equal(streamingEntries[0]!.grouped, false);
  assert.equal(streamingEntries[0]!.detailsRun, run);
  assert.equal(streamingEntries[1]!.kind, "stream");
  assert.equal(streamingEntries[1]!.grouped, true, "流式草稿应与同说话人的前一条分组");
  assert.equal(streamingEntries[1]!.detailsRun, undefined, "同一 run 不重复挂推理详情");
  assert.equal(committedEntries[1]!.kind, "message");
  assert.equal(committedEntries[1]!.grouped, true, "落盘后分组保持一致不跳变");
  assert.equal(committedEntries[1]!.detailsRun, undefined);

  // NPC 同名不同 path 不分组
  const npcA: PublicMessage = {
    ...messageBase("npc-a", 1),
    kind: "message",
    author: { kind: "npc", id: "npc", label: "卫兵", path: "人物/卫兵甲.json" },
    text: "站住。",
    intent: "chat",
    mentions: [],
  };
  const npcB: PublicMessage = {
    ...npcA,
    ...messageBase("npc-b", 2),
    author: { ...npcA.author, path: "人物/卫兵乙.json" },
  };
  assert.equal(grouped(npcA, { ...npcA, ...messageBase("npc-a2", 2) }), true);
  assert.equal(grouped(npcA, npcB), false);
});

const entryDefaults = {
  grouped: false,
  speechOwner: "room",
  speechEnabled: false,
  onOpenCharacterCard: () => {},
  onQuickMention: () => {},
  resolveNpcPortrait: () => undefined,
};

function renderEntry(props: ComponentProps<typeof MessageEntry>) {
  return renderToStaticMarkup(
    createElement(TooltipProvider, null, createElement(MessageEntry, props)),
  );
}

test("只有自己的待提交行动显示改为聊天，转换后旗帜和操作入口一起消失", () => {
  const render = (message: PublicMessage, viewer = "player") =>
    renderEntry({
      ...entryDefaults,
      kind: "message",
      message,
      currentPlayerId: viewer,
      speechId: message.id,
      onConvertToChat: () => {},
    });
  const pending = { ...player("pending", 0), pendingAgent: true };
  assert.match(render(pending), /改为聊天/);
  assert.match(render(pending), /aria-label="行动"/);
  assert.doesNotMatch(render(pending, "other"), /改为聊天/);
  assert.doesNotMatch(render({ ...pending, pendingAgent: undefined }), /改为聊天/);
  assert.doesNotMatch(
    render(playerChat({ ...pending, pendingAgent: undefined })),
    /改为聊天|aria-label="行动"/,
  );
});

test("连续预写旁白从播放开始就合并头像，完成与追加下一条不改变已有分组", () => {
  const scripted = (id: string, minute: number): Extract<ChatMessage, { kind: "scripted" }> => ({
    ...messageBase(id, minute),
    kind: "scripted",
    senderId: "agent",
    nickname: "主持人",
    text: id,
  });
  const first = scripted("first", 0);
  const next = scripted("second", 1);
  const playing = chatTimeline([first, { ...next, status: "running" }]);
  const finished = chatTimeline([first, next]);
  assert.equal(playing[1]!.grouped, true, "第二条播放时不先挂载一个会在完成后消失的头像");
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
  assert.equal(chatTimeline([first, npc])[1]!.grouped, false, "旁白切换到 NPC 时展示头像");
  assert.equal(
    chatTimeline([npc, { ...npc, id: "npc-next", status: "running" }])[1]!.grouped,
    true,
  );
  assert.equal(
    chatTimeline([npc, { ...npc, id: "other", speakerPath: "人物/另一名卫兵.json" }])[1]!.grouped,
    false,
    "同名但不同人物不共用头像",
  );
  assert.equal(chatTimeline([first, { ...next, status: "failed" }])[1]!.grouped, false);
});

test("准备卡与内部运行不占行；异常终态按 anchorSequence 定位，活跃运行永远沉底且在打字时隐藏呼吸点", () => {
  const ready: ChatMessage = {
    ...messageBase("ready", 0),
    kind: "card",
    senderId: "system",
    nickname: "系统",
    card: { type: "ready", players: [] },
  };
  const m1 = player("m1", 1);
  const m2 = player("m2", 5);
  const internalRunning: AgentRun = {
    ...runBase("internal", 1, 0),
    internal: true,
    status: "running",
  };
  const companionBg: AgentRun = {
    ...runBase("companion-bg", 2, 1),
    companionId: "companion",
    internal: true,
    status: "running",
  };
  const failedAt1: AgentRun = { ...runBase("failed-1", 3, 1), status: "failed" };
  const cancelledAt5: AgentRun = { ...runBase("cancelled-5", 4, 5), status: "cancelled" };
  const running: AgentRun = { ...runBase("running", 2, 1), status: "running", attemptId: "a" };
  const queued: AgentRun = { ...runBase("queued", 5, 5), status: "queued" };

  assert.equal(marksChatUnread({ type: "message", cursor: 1, message: ready }), false);
  assert.equal(marksChatUnread({ type: "message", cursor: 2, message: m1 }), true);
  const unread = (run: AgentRun) => marksChatUnread({ type: "run", cursor: 3, run });
  assert.ok(
    unread(failedAt1) && unread(cancelledAt5) && unread({ ...running, status: "interrupted" }),
  );
  assert.ok(!unread(running) && !unread(queued) && !unread({ ...running, status: "complete" }));
  assert.equal(unread({ ...companionBg, status: "failed" }), false);

  // 活跃运行无流式草稿时沉底显示，即使它的 sequence 和 anchorSequence 比 m2 小
  const runs = [internalRunning, companionBg, failedAt1, cancelledAt5, running, queued];
  const waitingEntries = chatTimeline([ready, m1, m2], runs);
  assert.deepEqual(
    waitingEntries.map((entry) => entry.key),
    ["m1", "failed-1", "m2", "cancelled-5", "running", "queued"],
  );
  assert.equal(waitingEntries.at(-2)?.detailsRun, running);

  // 一旦该 running 运行有活跃流式草稿，隐藏底部 WaitingLine 行，由流式行承接 detailsRun
  const draft = streamBase("draft-1", running.id, 6, "火光闪动…");
  const typingEntries = chatTimeline([ready, m1, m2], runs, [draft]);
  assert.deepEqual(
    typingEntries.map((entry) => entry.key),
    ["m1", "failed-1", "m2", "cancelled-5", "draft-1", "queued"],
  );
  assert.equal(typingEntries[4]!.kind, "stream");
  assert.equal(typingEntries[4]!.detailsRun, running);
});

test("流式输出默认隐藏重连和实时草稿，切换时只显示仍有效的内容", () => {
  const store = new RoomChatStore({} as GameClient, "room");
  const run: AgentRun = { ...runBase("host", 3), status: "running" };
  const draft = streamBase("opening", run.id, 5, "故事");
  store.initialize({ ...emptyRoomChat(), runs: [run], streams: [draft] });
  assert.deepEqual(store.getStreamsSnapshot(), []);
  assert.deepEqual(
    store.getTimelineSnapshot().map((entry) => entry.kind),
    ["run"],
  );
  store.acceptStream({ ...draft, text: "故事正在展开" });
  assert.deepEqual(store.getStreamsSnapshot(), []);
  store.setStreamingOutput(true);
  assert.equal(store.getStreamsSnapshot()[0]?.text, "故事正在展开");
  store.setStreamingOutput(false);
  assert.deepEqual(
    store.getTimelineSnapshot().map((entry) => entry.kind),
    ["run"],
  );
  store.acceptMessage({ ...hostMessage(draft.id, 5, "故事开始了。"), sourceRunId: run.id });
  assert.equal(store.getTimelineSnapshot()[0]?.kind, "message");
  store.setStreamingOutput(true);
  assert.deepEqual(store.getStreamsSnapshot(), []);
});

test("草稿原位转为公开消息，按单条、整段或运行结束清理并行草稿", () => {
  const store = new RoomChatStore({} as GameClient, "room");
  store.setStreamingOutput(true);
  const run: AgentRun = { ...runBase("host", 3), status: "running" };
  const other: AgentRun = { ...runBase("guide", 4), companionId: "guide", status: "running" };
  store.acceptRun(run);
  const ids = () => store.getSnapshot().streams.map((s) => s.id);
  store.applyEvent({
    type: "stream",
    cursor: 1,
    sourceRunId: run.id,
    stream: streamBase("opening", run.id, 5, "故事正在…"),
  });
  assert.deepEqual(
    store.getTimelineSnapshot().map((e) => [e.kind, e.key]),
    [["stream", "opening"]],
  );
  const before = store.getTimelineSnapshot();
  store.acceptStream(streamBase("opening", run.id, 5, "故事正在展开…"));
  const after = store.getTimelineSnapshot()[0]!;
  assert.equal(after.kind === "stream" && after.stream.text, "故事正在展开…");
  assert.equal(before[0]?.kind === "stream" && before[0].stream.text, "故事正在…");
  store.acceptMessage({ ...hostMessage("opening", 5, "故事开始了。"), sourceRunId: run.id });
  assert.deepEqual(ids(), []);
  assert.deepEqual(
    store.getTimelineSnapshot().map((e) => [e.kind, e.key, e.detailsRun?.id]),
    [
      ["message", "opening", run.id],
      ["run", run.id, undefined],
    ],
  );

  store.acceptRun(other);
  store.acceptStream(streamBase("a", run.id, 6, "半截甲"));
  store.acceptStream(
    streamBase("b", other.id, 6, "队友发言", { kind: "companion", id: "guide", label: "向导" }),
  );
  store.acceptStream(streamBase("bad", run.id, 7, "校验失败"));
  assert.deepEqual(ids(), ["a", "b", "bad"]);
  store.applyEvent({
    type: "stream",
    cursor: 2,
    sourceRunId: run.id,
    draftId: "bad",
    stream: null,
  });
  assert.deepEqual(ids(), ["a", "b"]);
  store.applyEvent({ type: "stream", cursor: 3, sourceRunId: run.id, stream: null });
  assert.deepEqual(ids(), ["b"]);
  store.acceptRun({ ...other, revision: 1, status: "complete", internal: true });
  assert.deepEqual(ids(), []);
  store.acceptRun({ ...run, revision: 1, status: "complete", internal: true });
  assert.deepEqual(
    store.getTimelineSnapshot().map((e) => e.key),
    ["opening"],
  );
});

test("历史消息修订后重新分组，移动的行动在提交后清除待处理标记", () => {
  const store = new RoomChatStore({} as GameClient, "room");
  const first = player("first", 1);
  const next = player("next", 2);
  store.initialize({ ...emptyRoomChat(), messages: [first, next] });
  assert.equal(store.getTimelineSnapshot()[1]!.grouped, true);
  store.acceptMessage({ ...playerChat(first), revision: 1 });
  assert.equal(store.getTimelineSnapshot()[1]!.grouped, false);
  store.acceptMessage(player("later", 3));
  store.acceptMessage({ ...next, revision: 1, sequence: 4, pendingAgent: true });
  assert.equal(store.getSnapshot().messages.at(-1)?.id, next.id);
  assert.deepEqual(store.getSnapshot().pendingMessageIds, [next.id]);
  store.acceptMessage({ ...next, revision: 2, sequence: 4, pendingAgent: false });
  assert.deepEqual(store.getSnapshot().pendingMessageIds, []);
});

test("主持公开发言与检定按顺序独立显示，前插历史和重试保留消息键", () => {
  const run: AgentRun = {
    ...runBase("run", 1, 4),
    attemptId: "attempt",
    internal: true,
    agentMessages: [native],
  };
  const prompt = { ...hostMessage("prompt", 2, "请进行检定"), sourceRunId: run.id };
  const dice: Extract<ChatMessage, { kind: "dice" }> = {
    ...messageBase("dice", 3),
    kind: "dice",
    senderId: "agent",
    nickname: "主持人",
    dice: {
      expression: "1d20",
      reason: "察觉",
      deadline: 0,
      rolls: [18],
      total: 18,
      sourceRunId: run.id,
      sourceAttemptId: run.attemptId,
      afterMessageIndex: 0,
    },
  };
  const result = { ...hostMessage("result", 4, "你发现了入口"), sourceRunId: run.id };
  const store = new RoomChatStore({} as GameClient, "room");
  store.acceptRun(run);
  for (const message of [
    prompt,
    result,
    dice,
    player("older", 0),
    { ...result, revision: 1, text: "入口打开" },
  ])
    store.acceptMessage(message);
  store.acceptRun({ ...run, revision: 1, attemptId: "retry" });
  const entries = store.getSnapshot().timeline;
  assert.deepEqual(
    entries.map((entry) => entry.key),
    ["older", "prompt", "dice", "result"],
  );
  assert.deepEqual(
    entries.slice(1).map((entry) => (entry.kind === "message" ? chatText(entry.message) : "")),
    ["请进行检定", "1d20: 18", "入口打开"],
  );
  assert.equal(entries[1]!.detailsRun?.attemptId, "retry", "首条公开消息挂推理详情");
  assert.equal(entries[2]!.detailsRun, undefined, "检定卡不消耗推理详情");
  assert.equal(entries[3]!.detailsRun, undefined, "同 run 后续消息不重复挂推理详情");
});

test("后台队友运行只在首条发言显示详情，重复或较旧的用量快照不覆盖新值", () => {
  const run: AgentRun = {
    ...runBase("source", 1),
    runId: "shared-run",
    companionId: "guide",
    replyToMessageId: "trigger",
    internal: true,
    status: "running",
    agentMessages: [native],
  };
  const first: PublicMessage = {
    ...hostMessage("first", 3, "石门开了。"),
    author: { kind: "companion", id: "guide", label: "向导" },
    runId: run.runId,
    sourceRunId: run.id,
    replyToMessageId: run.replyToMessageId,
  };
  const second = { ...first, ...messageBase("second", 5), text: "我进去看看。" };
  const store = new RoomChatStore({} as GameClient, "room");
  store.initialize({ ...emptyRoomChat(), messages: [first, player("unrelated", 4), second] });
  store.acceptRun(run);
  const loaded = store.getTimelineSnapshot();
  assert.deepEqual(
    loaded.map((e) => e.detailsRun?.id),
    [run.id, undefined, undefined],
  );
  const updated = {
    ...run,
    revision: 2,
    agentMessages: [{ ...native, usage: { ...usage, output: 4, totalTokens: 16 } }],
  };
  store.acceptRun(updated);
  store.acceptRun({ ...run, revision: 2 });
  store.acceptRun(run);
  const refreshed = store.getTimelineSnapshot();
  assert.equal(refreshed[0]!.detailsRun?.agentMessages[0]?.usage.totalTokens, 16);
  assert.deepEqual(
    refreshed.map((entry) => entry.detailsRun?.id),
    [run.id, undefined, undefined],
  );
  store.reset();
  store.acceptRun({ ...updated, status: "complete" });
  assert.deepEqual(store.getTimelineSnapshot(), []);
  store.acceptMessage(first);
  const [entry] = store.getTimelineSnapshot();
  assert.ok(entry?.kind === "message" && entry.message.kind === "message");
  assert.equal(entry.message.replyToMessageId, "trigger");
  assert.equal(entry.detailsRun?.id, run.id);
});

test("未完成检定失败后保留失败卡，主持终止状态与运行行均正确定位", () => {
  const run: AgentRun = {
    ...runBase("run", 1, 3),
    attemptId: "attempt",
    status: "running",
    agentMessages: [native],
  };
  const dice: Extract<ChatMessage, { kind: "dice" }> = {
    ...messageBase("dice", 3),
    kind: "dice",
    senderId: "agent",
    nickname: "主持人",
    status: "failed",
    error: "主持已终止，本次掷骰未完成。",
    dice: {
      expression: "1d20",
      reason: "察觉",
      deadline: Date.now() + 30_000,
      sourceRunId: run.id,
      sourceAttemptId: run.attemptId,
      afterMessageIndex: 0,
    },
  };
  const prompt = { ...hostMessage("prompt", 2, "请进行检定"), sourceRunId: run.id };
  for (const status of ["running", "failed"] as const) {
    const entries = chatTimeline([prompt, dice], [{ ...run, status }]);
    assert.deepEqual(
      entries.map((entry) => entry.key),
      ["prompt", "dice", "run"],
    );
    const runEntry = entries[2]!;
    assert.equal(runEntry.kind, "run");
    assert.equal(runEntry.run.status, status);
    assert.equal(entries[0]!.detailsRun?.id, run.id);
    assert.equal(runEntry.detailsRun, undefined);
  }
});

test("失败骰子不显示点数、倒计时或可操作按钮，完成结果仍保留", () => {
  const dice: Extract<ChatMessage, { kind: "dice" }> = {
    ...messageBase("dice", 1),
    kind: "dice",
    senderId: "agent",
    nickname: "主持人",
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

test("队友逐条渲染公开消息，展示未在正文中链接的 mentions 并按用途显示行动旗帜", () => {
  const companion = (
    id: string,
    minute: number,
    draft: Pick<PublicMessage, "text" | "intent" | "mentions">,
  ): PublicMessage => ({
    ...messageBase(id, minute),
    kind: "message",
    author: { kind: "companion", id: "companion", label: "向导" },
    replyToMessageId: "trigger",
    ...draft,
  });
  const chat = companion("chat", 1, { text: "我来开路。", intent: "chat", mentions: [] });
  const action = companion("action", 2, { text: "推开石门", intent: "action", mentions: [] });
  const mentioned = companion("mentioned", 3, {
    text: "这道门有锁吗？",
    intent: "chat",
    mentions: [{ id: "agent", label: "主持人" }],
  });
  const inlineMentioned = companion("inline-mentioned", 4, {
    text: "[@主持人](#mention/agent) 我来查一下。",
    intent: "chat",
    mentions: [
      { id: "agent", label: "主持人" },
      { id: "p1", label: "冒险者" },
    ],
  });
  const articles = [chat, action, mentioned, inlineMentioned].map((message) =>
    renderEntry({ ...entryDefaults, kind: "message", message, speechId: message.id }),
  );
  assert.match(articles[0]!, /我来开路。/);
  assert.doesNotMatch(articles[0]!, /aria-label="行动"/);
  assert.match(articles[1]!, /推开石门/);
  assert.match(articles[1]!, /aria-label="行动"/);
  assert.match(articles[2]!, /@主持人/);
  assert.match(articles[2]!, /这道门有锁吗？/);
  assert.doesNotMatch(articles[2]!, /aria-label="行动"/);
  assert.match(articles[3]!, /@冒险者/);
  assert.equal(
    (articles[3]!.match(/@主持人/g) ?? []).length,
    1,
    "正文已有链接的不重复渲染顶部标签",
  );
});

test("MessageEntry 支持渲染流式草稿与异常运行重试按钮", () => {
  const draft = streamBase("draft-render", "run-1", 1, "火把照亮了通道。");
  const streamHtml = renderEntry({
    ...entryDefaults,
    kind: "stream",
    stream: draft,
    speechId: draft.id,
  });
  assert.match(streamHtml, /火把照亮了通道。/);
  assert.match(streamHtml, /aria-busy="true"/);

  const failedRun: AgentRun = {
    ...runBase("failed-run", 2, 1),
    status: "failed",
    retryable: true,
    error: "网络超时",
    inputBatch: { id: "batch-1", state: "received" },
  };
  const runHtml = renderEntry({
    ...entryDefaults,
    kind: "run",
    run: failedRun,
    isHost: true,
    onRetry: () => {},
    speechId: failedRun.id,
  });
  assert.match(runHtml, /网络超时/);
  assert.match(runHtml, /重试生成/);
});

test("掷骰倒计时进度条在超长超时或已超时时正确钳制到 [0, 1]", () => {
  const makeDice = (offsetMs: number): Extract<ChatMessage, { kind: "dice" }> => ({
    ...messageBase("dice-progress", 1),
    kind: "dice",
    senderId: "agent",
    nickname: "主持人",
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
