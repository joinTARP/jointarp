import { test } from "bun:test";
import { strict as assert } from "node:assert";

import type { AssistantMessage } from "@earendil-works/pi-ai";

import { PublicAgentStream } from "../node/agent/public-stream";
import { applyAgentParts, applyChatEvent, applyRunEvent, chatText } from "./agent-message";
import {
  agentRunSchema,
  chatEventSchema,
  messageSchema,
  type AgentRun,
  type ChatMessage,
  type PublicAgentEvent,
} from "./game";

function native(): AssistantMessage {
  return {
    role: "assistant",
    content: [],
    api: "test",
    provider: "test",
    model: "test-model",
    timestamp: 1,
    stopReason: "pending",
    usage: {
      input: 1,
      output: 2,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 3,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
  };
}
const base: AgentRun = {
  id: "123e4567-e89b-42d3-a456-426614174000",
  roomId: "123e4567-e89b-42d3-a456-426614174001",
  sequence: 1,
  anchorSequence: 0,
  senderId: "agent",
  nickname: "主持人",
  createdAt: "now",
  agentMessages: [],
  revision: 1,
  attemptId: "123e4567-e89b-42d3-a456-426614174002",
  status: "running",
};

test("队友公开消息和运行记录各自保留回复目标，聊天只显示已提交正文", () => {
  const replyToMessageId = "123e4567-e89b-42d3-a456-426614174003";
  const run = agentRunSchema.parse({
    ...base,
    replyToMessageId,
    companionId: "companion",
    internal: true,
    status: "complete",
    agentMessages: [
      { ...native(), stopReason: "error", content: [{ type: "text", text: "失败草稿" }] },
      { ...native(), stopReason: "stop", content: [{ type: "text", text: "模型正文" }] },
    ],
  });
  assert.equal("kind" in run, false);
  assert.equal(run.status, "complete");
  assert.equal(run.internal, true);
  assert.equal("text" in run, false);
  assert.equal(run.replyToMessageId, replyToMessageId);
  assert.equal(run.agentMessages[1].usage.totalTokens, 3);

  const submitted = {
    id: "123e4567-e89b-42d3-a456-426614174004",
    roomId: base.roomId,
    sequence: 2,
    revision: 1,
    createdAt: base.createdAt,
    kind: "message",
    author: { kind: "companion", id: "companion", label: "苏棠" },
    text: "陆川，你看到了什么？",
    intent: "chat",
    mentions: [{ id: "player", label: "陆川" }],
    replyToMessageId,
    runId: run.id,
    sourceRunId: run.id,
    status: "complete",
  } satisfies ChatMessage;
  const parsed = messageSchema.parse(submitted);
  assert.deepEqual(parsed, submitted);
  assert.equal("agentMessages" in parsed, false);
  assert.equal(chatText(parsed), submitted.text);
});

function agentUpdate(events: PublicAgentEvent[]) {
  return {
    type: "agent",
    cursor: 3,
    runId: base.id,
    attemptId: base.attemptId!,
    revision: 2,
    events,
  };
}

test("pi 公开适配保留原生模型及用量，隔离思考工具和签名，处理多步与内容索引重用", () => {
  const events: PublicAgentEvent[] = [];
  const adapter = new PublicAgentStream((event) => events.push(event), { text: false });
  for (const text of ["第一段", "第二段"]) {
    const message = native();
    adapter.accept({ type: "message_start", message });
    adapter.accept({
      type: "message_update",
      message,
      assistantMessageEvent: {
        type: "thinking_delta",
        contentIndex: 0,
        delta: "秘密",
        partial: message,
      },
    });
    adapter.accept({
      type: "message_update",
      message,
      assistantMessageEvent: { type: "text_start", contentIndex: 1, partial: message },
    });
    adapter.accept({
      type: "message_update",
      message,
      assistantMessageEvent: { type: "text_delta", contentIndex: 1, delta: text, partial: message },
    });
    adapter.accept({
      type: "message_update",
      message,
      assistantMessageEvent: { type: "text_end", contentIndex: 1, content: text, partial: message },
    });
    message.content = [
      { type: "thinking", thinking: "秘密", thinkingSignature: "secret-signature" },
      { type: "text", text },
      { type: "toolCall", id: "tool", name: "read", arguments: { secret: "幕后资料" } },
    ];
    message.errorMessage = "private-error";
    message.stopReason = "stop";
    adapter.accept({ type: "message_end", message });
    message.content[1] = { type: "text", text: "后续修改不应影响已发事件" };
  }
  const event = chatEventSchema.parse(agentUpdate(events));
  assert.equal(event.type, "agent");
  const result = applyRunEvent(base, event);
  assert.deepEqual(
    result.agentMessages.map(({ model, usage, content }) => ({ model, usage, content })),
    Array.from({ length: 2 }, () => ({
      model: "test-model",
      usage: native().usage,
      content: [],
    })),
  );
  for (const secret of [
    "第一段",
    "第二段",
    "秘密",
    "signature",
    "幕后资料",
    "private-error",
    "partial",
  ])
    assert.ok(!JSON.stringify(events).includes(secret));
});

test("Pi 运行流的工具白名单保留调用事件，房间协议拒绝工具增量", () => {
  const events: PublicAgentEvent[] = [];
  const adapter = new PublicAgentStream((event) => events.push(event), {
    text: false,
    toolNames: new Set(["submit_message"]),
  });
  const message = native();
  const toolCall = {
    type: "toolCall" as const,
    id: "say-1",
    name: "submit_message",
    arguments: { text: "" },
  };
  message.content = [toolCall];
  adapter.accept({ type: "message_start", message });
  adapter.accept({
    type: "message_update",
    message,
    assistantMessageEvent: { type: "toolcall_start", contentIndex: 0, partial: message },
  });
  toolCall.arguments.text = "我在";
  adapter.accept({
    type: "message_update",
    message,
    assistantMessageEvent: {
      type: "toolcall_delta",
      contentIndex: 0,
      delta: '\"我在',
      partial: message,
    },
  });
  toolCall.arguments.text = "我在，跟紧我。";
  adapter.accept({
    type: "message_update",
    message,
    assistantMessageEvent: {
      type: "toolcall_end",
      contentIndex: 0,
      toolCall,
      partial: message,
    },
  });
  message.content.push({ type: "text", text: "不应公开的普通文本" });
  message.content.push({ type: "toolCall", id: "read-1", name: "read", arguments: {} });
  message.stopReason = "toolUse";
  adapter.accept({ type: "message_end", message });

  assert.deepEqual(
    events.map(({ type }) => type),
    ["message_start", "toolcall_start", "toolcall_delta", "toolcall_end", "message_end"],
  );
  assert.deepEqual(applyAgentParts([], events)[0].content, [toolCall]);
  assert.equal(
    events.find((event) => event.type === "toolcall_delta")?.toolCall.arguments.text,
    "我在",
  );
  assert.ok(!JSON.stringify(events).includes("不应公开"));
  assert.ok(!JSON.stringify(events).includes('"read"'));
  assert.equal(chatEventSchema.safeParse(agentUpdate(events)).success, false);
  assert.equal(
    chatEventSchema.safeParse(
      agentUpdate([{ type: "text_delta", messageIndex: 0, contentIndex: 0, delta: "模型草稿" }]),
    ).success,
    false,
  );
});

test("重复增量不重复追加，缺段触发快照恢复，重试隔离旧 attempt，旧快照不覆盖新版", () => {
  const initial = {
    type: "agent" as const,
    cursor: 2,
    runId: base.id,
    attemptId: base.attemptId!,
    revision: 2,
    events: [{ type: "message_start" as const, messageIndex: 0, message: native() }],
  };
  const once = applyRunEvent(base, initial);
  assert.equal(applyRunEvent(once, initial), once);
  assert.throws(() => applyRunEvent(once, { ...initial, revision: 4 }));
  assert.throws(() => applyRunEvent(undefined, initial));
  const reset: AgentRun = { ...base, revision: 4, attemptId: "second" };
  assert.equal(applyRunEvent(reset, initial), reset);
  assert.throws(() => applyRunEvent(reset, { ...initial, revision: 5 }));

  const messageV1: ChatMessage = {
    id: "123e4567-e89b-42d3-a456-426614174005",
    roomId: base.roomId,
    sequence: 1,
    revision: 1,
    createdAt: base.createdAt,
    kind: "message",
    author: { kind: "host", id: "agent", label: "主持人" },
    text: "旧版本",
    intent: "chat",
    mentions: [],
    status: "complete",
  };
  const messageV2: ChatMessage = { ...messageV1, revision: 2, text: "新版本" };
  const updated = applyChatEvent([messageV1], { type: "message", cursor: 4, message: messageV2 });
  assert.equal(chatText(updated[0]), "新版本");
  assert.equal(
    applyChatEvent(updated, { type: "message", cursor: 1, message: messageV1 }),
    updated,
  );
});

test("流式思考期间同步实测用量，同一快照不重复发送，终态替换而非累加", () => {
  const events: PublicAgentEvent[] = [];
  const adapter = new PublicAgentStream((event) => events.push(event));
  const message = native();
  adapter.accept({ type: "message_start", message });
  message.usage = { ...message.usage, input: 120, cacheRead: 30, output: 5, totalTokens: 155 };
  for (let i = 0; i < 2; i++)
    adapter.accept({
      type: "message_update",
      message,
      assistantMessageEvent: {
        type: "thinking_delta",
        contentIndex: 0,
        delta: "私密推理",
        partial: message,
      },
    });
  assert.equal(events.filter((event) => event.type === "usage").length, 1);
  const project = () => {
    const parsed = chatEventSchema.parse(agentUpdate(events));
    assert.equal(parsed.type, "agent");
    return applyRunEvent(base, parsed);
  };
  const live = project();
  assert.equal(live.agentMessages[0].usage.totalTokens, 155);
  message.usage.output = 10;
  message.usage.totalTokens = 160;
  assert.equal(live.agentMessages[0].usage.totalTokens, 155);
  message.stopReason = "stop";
  adapter.accept({ type: "message_end", message });
  const final = project();
  assert.equal(final.agentMessages[0].usage.totalTokens, 160);
  assert.equal(JSON.stringify(events).includes("私密推理"), false);
});
