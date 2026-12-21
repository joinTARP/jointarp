import { expect, onTestFinished, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { createTestModule } from "@jointarp/module/testing/test-module";
import { Type } from "typebox";

import type { AgentDetail } from "../../shared/agent-details";
import {
  applyAgentParts,
  companionSegments,
  publicAssistantText,
} from "../../shared/agent-message";
import { parseCompanionOutput } from "../../shared/companion";
import type { PublicAgentEvent } from "../../shared/game";
import { parseNarrative } from "../../shared/narrative";
import { createSession } from "../sessions/session-store";
import { parseAcpModels } from "./acp-client";
import { AcpMcpBridge } from "./acp-mcp-bridge";
import {
  createAcpRuntime,
  eventStream,
  extractAcpPromptMetrics,
  mapSessionUpdate,
  normalizeAcpUsage,
  promptText,
  selectAcpModel,
  shouldRetryAcpPrompt,
} from "./acp-runtime";
import { filterCompanionInput } from "./companion-input";
import { createHybridRuntime } from "./hybrid-runtime";

test("ACP 事件投影保持文本和工具调用的内容索引及最终正文", () => {
  const events: any[] = [];
  const stream = eventStream(
    (event) => events.push(event),
    "antigravity",
    "model",
    (notification) =>
      notification.kind === "text" ? [{ type: "text", delta: notification.delta }] : [],
    undefined,
    undefined,
    true,
  );

  stream.accept({ kind: "text", delta: "先读文件" });
  stream.toolCall({ id: "call-1", name: "read", arguments: { path: "game/a.md" } });
  stream.finish("stop");

  expect(events.filter((event) => event.type === "text_start")[0].contentIndex).toBe(0);
  expect(events.filter((event) => event.type === "toolcall_start")[0].contentIndex).toBe(1);
  expect(events.at(-1).message.content).toEqual([
    { type: "text", text: "先读文件" },
    { type: "toolCall", id: "call-1", name: "read", arguments: { path: "game/a.md" } },
  ]);
});

test("主持 ACP 隔离工具前过程播报、不泄露内部工具并正确解析叙事分段", () => {
  const events: PublicAgentEvent[] = [];
  const details = new Map<string, AgentDetail>();
  const stream = eventStream(
    (event) => events.push(event),
    "grok-build",
    "grok-4.7",
    mapSessionUpdate,
    (detail) => details.set(detail.id, detail),
    undefined,
    { text: true, preambleMode: "narrative" },
  );

  stream.accept({
    update: {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "先核对模组主持流程和当前状态，再裁定踢门这一下。" },
    },
  });
  stream.accept({
    update: {
      sessionUpdate: "tool_call",
      toolCallId: "tc-1",
      title: "read",
      status: "in_progress",
      rawInput: { path: "world/当前世界" },
    },
  });
  stream.toolCall({ id: "mcp-1", name: "read", arguments: { path: "world/当前世界" } });
  stream.accept({
    update: {
      sessionUpdate: "tool_call_update",
      toolCallId: "tc-1",
      status: "completed",
      rawOutput: { ok: true },
    },
  });
  stream.accept({
    update: {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "石板卡死，踢门不会打开；先记下变化，再叙述结果。" },
    },
  });
  stream.accept({
    update: {
      sessionUpdate: "tool_call",
      toolCallId: "tc-2",
      title: "batch_update",
      status: "completed",
    },
  });
  stream.toolCall({ id: "mcp-2", name: "batch_update", arguments: { updates: [] } });
  stream.accept({
    update: {
      sessionUpdate: "agent_message_chunk",
      content: {
        type: "text",
        text: '<message narrator>\n吕明亮走到墓口，一脚踢在厚石板上。\n</message>\n<message npc path="npc/顾遥" name="陌生女子">\n外面……是有人吗？\n</message>',
      },
    },
  });
  const result = stream.finish("stop");

  const messages = applyAgentParts([], events);
  expect(messages).toHaveLength(1);
  expect(messages[0]!.content.some((part) => part.type === "toolCall")).toBe(false);
  const segments = parseNarrative(publicAssistantText(messages[0]!));
  expect(segments).toEqual([
    { key: 0, kind: "narrator", name: "主持人", text: "吕明亮走到墓口，一脚踢在厚石板上。" },
    {
      key: 48,
      kind: "npc",
      path: "npc/顾遥",
      name: "陌生女子",
      text: "外面……是有人吗？",
    },
  ]);
  expect(result.text).not.toContain("石板卡死");
  expect(result.text).toContain("<message narrator>");

  const detailList = [...details.values()];
  expect(detailList.filter((item) => item.kind === "thinking").map((item) => item.text)).toEqual([
    "先核对模组主持流程和当前状态，再裁定踢门这一下。",
    "石板卡死，踢门不会打开；先记下变化，再叙述结果。",
  ]);
  const toolEntries = detailList.filter((item) => item.kind === "tool");
  expect(toolEntries).toHaveLength(2);
  expect(toolEntries[0]).toMatchObject({
    id: "tool:tc-1",
    text: "read",
    status: "complete",
  });
});

test("主持 ACP 在工具调用前后分别输出叙事时切分为独立消息且不丢失内容", () => {
  const events: PublicAgentEvent[] = [];
  const details = new Map<string, AgentDetail>();
  const stream = eventStream(
    (event) => events.push(event),
    "grok-build",
    "grok-4.7",
    mapSessionUpdate,
    (detail) => details.set(detail.id, detail),
    undefined,
    { text: true, preambleMode: "narrative" },
  );

  stream.accept({
    update: {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "<mess" },
    },
  });
  expect(events).toHaveLength(0);
  stream.accept({
    update: {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "age narrator>\n你深吸一口气，准备发力。\n</message>" },
    },
  });
  expect(events.some((event) => event.type === "text_delta")).toBe(true);

  stream.accept({
    update: {
      sessionUpdate: "tool_call",
      toolCallId: "dice-1",
      title: "roll_dice",
      status: "completed",
    },
  });
  stream.accept({
    update: {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "检定失败。<message narrator>\n石板纹丝不动。\n</message>" },
    },
  });
  stream.finish("stop");

  const messages = applyAgentParts([], events);
  expect(messages).toHaveLength(2);
  expect(parseNarrative(publicAssistantText(messages[0]!)).map((item) => item.text)).toEqual([
    "你深吸一口气，准备发力。",
  ]);
  expect(parseNarrative(publicAssistantText(messages[1]!)).map((item) => item.text)).toEqual([
    "石板纹丝不动。",
  ]);
  expect(
    [...details.values()].some((item) => item.kind === "thinking" && item.text === "检定失败。"),
  ).toBe(true);
});

test("主持 ACP 未写分段标签且无后续工具时在结束时兜底公开正文并合并思考分片", () => {
  const events: PublicAgentEvent[] = [];
  const details = new Map<string, AgentDetail>();
  const stream = eventStream(
    (event) => events.push(event),
    "grok-build",
    "grok-4.7",
    mapSessionUpdate,
    (detail) => details.set(detail.id, detail),
    undefined,
    { text: true, preambleMode: "narrative" },
  );

  stream.accept({
    update: {
      sessionUpdate: "agent_thought_chunk",
      content: { type: "text", text: "先判断" },
    },
  });
  stream.accept({
    update: {
      sessionUpdate: "agent_thought_chunk",
      content: { type: "text", text: "石板重量" },
    },
  });
  stream.accept({
    update: {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "门纹丝不动。" },
    },
  });
  stream.finish("stop");

  const messages = applyAgentParts([], events);
  expect(messages).toHaveLength(1);
  expect(publicAssistantText(messages[0]!)).toBe("门纹丝不动。");
  const thoughts = [...details.values()].filter((item) => item.kind === "thinking");
  expect(thoughts).toEqual([
    { id: "thinking:0", kind: "thinking", text: "先判断石板重量", status: "complete" },
  ]);
});

test("队友 ACP 走正文标签真流式，隔离工具前播报且不兜底泄露无标签自言自语", () => {
  const events: PublicAgentEvent[] = [];
  const details = new Map<string, AgentDetail>();
  const stream = eventStream(
    (event) => events.push(event),
    "grok-build",
    "grok-4.7",
    mapSessionUpdate,
    (detail) => details.set(detail.id, detail),
    undefined,
    {
      text: true,
      preambleMode: "companion",
    },
  );

  stream.accept({
    update: {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "先查一下角色资料。" },
    },
  });
  stream.accept({
    update: {
      sessionUpdate: "tool_call",
      toolCallId: "doc-1",
      title: "read",
      status: "completed",
    },
  });
  stream.accept({
    update: {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "<message chat>\n小心" },
    },
  });
  expect(events.some((event) => event.type === "text_delta")).toBe(true);
  stream.accept({
    update: {
      sessionUpdate: "agent_message_chunk",
      content: {
        type: "text",
        text: "头顶！\n</message>\n<message action>\n举起火把照向裂缝。\n</message>",
      },
    },
  });
  stream.finish("stop");

  const messages = applyAgentParts([], events);
  expect(companionSegments(messages)).toEqual([
    { kind: "chat", text: "小心头顶！" },
    { kind: "action", text: "举起火把照向裂缝。" },
  ]);

  const silentEvents: PublicAgentEvent[] = [];
  const silentStream = eventStream(
    (event) => silentEvents.push(event),
    "grok-build",
    "grok-4.7",
    mapSessionUpdate,
    undefined,
    undefined,
    { text: true, preambleMode: "companion" },
  );
  silentStream.accept({
    update: {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "我觉得这轮不需要说话。" },
    },
  });
  silentStream.finish("stop");
  expect(
    parseCompanionOutput(publicAssistantText(applyAgentParts([], silentEvents)[0]!)).segments,
  ).toEqual([]);
});

test("ACP 新会话提示包含系统内容和可恢复的对话记录", () => {
  expect(promptText("系统", ["补充"], "当前", ["用户：之前", "助手：回复"])).toContain(
    "系统\n\n补充\n\n## 已有对话记录\n用户：之前\n\n助手：回复\n\n## 当前输入\n当前",
  );
});

test("ACP 初始化广告可直接提供 Grok Build 模型和上下文能力", () => {
  expect(
    parseAcpModels({
      0: "invalid",
    }),
  ).toEqual([]);
  expect(
    parseAcpModels([
      {
        modelId: "grok-4.7",
        name: "Grok 4.7",
        _meta: { totalContextTokens: 256_000, supportsReasoningEffort: true },
      },
    ]),
  ).toEqual([
    {
      id: "grok-4.7",
      name: "Grok 4.7",
      contextWindow: 256_000,
      reasoning: true,
    },
  ]);
});

test("混合运行时只为 ACP provider 接管主持输入回执", () => {
  const runtime = createHybridRuntime({
    modelRuntime: async () => {
      throw new Error("测试不应创建 Pi 模型运行时");
    },
    acpAgents: { antigravity: { command: "/bin/false", args: ["acp"] } },
  });
  const handles = runtime.handlesInputReceipt;
  expect(typeof handles).toBe("function");
  if (typeof handles !== "function") throw new Error("混合运行时没有回执判定函数");
  expect(handles?.({ provider: "antigravity", model: "agy" } as any)).toBe(true);
  expect(handles?.({ provider: "openai", model: "gpt" } as any)).toBe(false);
});

test("ACP 只在尚未产生输出的瞬时错误上重试", () => {
  expect(
    shouldRetryAcpPrompt(new Error("temporary network failure"), {
      aborted: false,
      connectionClosed: false,
      emitted: false,
    }),
  ).toBe(true);
  expect(
    shouldRetryAcpPrompt(new Error("temporary network failure"), {
      aborted: false,
      connectionClosed: false,
      emitted: true,
    }),
  ).toBe(false);
  expect(
    shouldRetryAcpPrompt(new Error("401 unauthorized"), {
      aborted: false,
      connectionClosed: false,
      emitted: false,
    }),
  ).toBe(false);
});

test("ACP usage_update 区分上下文已用与窗口容量，并按增量记录美元费用且不被 message_end 覆盖", () => {
  const events: PublicAgentEvent[] = [];
  const windows: number[] = [];
  const usedList: number[] = [];
  let cumulativeUsd = 0;

  const stream = eventStream(
    (event) => events.push(event),
    "grok-build",
    "grok-4.7",
    mapSessionUpdate,
    undefined,
    (size) => windows.push(size),
    {
      text: true,
      preambleMode: "narrative",
      onContextTokens: (used) => usedList.push(used),
      consumeSessionCost: (amount) => {
        const delta = Math.max(0, amount - cumulativeUsd);
        if (amount > cumulativeUsd) cumulativeUsd = amount;
        return delta;
      },
    },
  );

  stream.accept({
    update: {
      sessionUpdate: "usage_update",
      used: 18_500,
      size: 256_000,
      cost: { amount: 0.012, currency: "USD" },
    },
  });
  stream.accept({
    update: {
      sessionUpdate: "usage_update",
      used: 19_200,
      size: 256_000,
      cost: { amount: 0.02, currency: "USD" },
    },
  });
  // 非 USD 货币（如 credits）不误记为美元费用
  stream.accept({
    update: {
      sessionUpdate: "usage_update",
      used: 19_200,
      size: 256_000,
      cost: { amount: 50, currency: "credits" },
    },
  });
  stream.accept({
    update: {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "<message narrator>\n石门开启。\n</message>" },
    },
  });
  const promptUsage = normalizeAcpUsage({
    inputTokens: 19_200,
    cachedReadTokens: 15_000,
    outputTokens: 320,
    thoughtTokens: 480,
    totalTokens: 20_000,
  });
  expect(promptUsage).toBeDefined();
  stream.recordUsage(promptUsage!);
  stream.finish("stop");

  expect(windows).toEqual([256_000, 256_000, 256_000]);
  expect(usedList).toEqual([18_500, 19_200, 19_200]);

  const messages = applyAgentParts([], events);
  expect(messages).toHaveLength(1);
  expect(messages[0]!.usage).toEqual({
    input: 4_200,
    output: 320,
    cacheRead: 15_000,
    cacheWrite: 0,
    reasoning: 480,
    totalTokens: 20_000,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.02 },
  });
});

test("normalizeAcpUsage 同时兼容不含缓存与已含缓存的 inputTokens", () => {
  // Anthropic 风格：inputTokens 不含 cachedReadTokens
  expect(
    normalizeAcpUsage({
      inputTokens: 200,
      cachedReadTokens: 8_000,
      outputTokens: 500,
      totalTokens: 8_700,
    }),
  ).toMatchObject({
    input: 200,
    cacheRead: 8_000,
    output: 500,
    totalTokens: 8_700,
  });

  // OpenAI / Grok 风格：inputTokens 已含 cachedReadTokens
  expect(
    normalizeAcpUsage({
      inputTokens: 8_200,
      cachedReadTokens: 8_000,
      outputTokens: 500,
      totalTokens: 8_700,
    }),
  ).toMatchObject({
    input: 200,
    cacheRead: 8_000,
    output: 500,
    totalTokens: 8_700,
  });
});

test("ACP 工具拆分消息后补录的 PromptResponse.usage 和补问累加不会丢失", () => {
  const events: PublicAgentEvent[] = [];
  const stream = eventStream(
    (event) => events.push(event),
    "grok-build",
    "grok-4.7",
    mapSessionUpdate,
    undefined,
    undefined,
    { text: true, preambleMode: "companion" },
  );

  // 首轮输出沉默后触发 nextTurn 补问，两次 prompt 的用量都应完整保留
  stream.recordUsage(
    normalizeAcpUsage({ inputTokens: 1_000, outputTokens: 20, totalTokens: 1_020 })!,
  );
  stream.nextTurn();
  stream.accept({
    update: {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "<message chat>\n我来了。\n</message>" },
    },
  });
  stream.recordUsage(
    normalizeAcpUsage({ inputTokens: 1_200, outputTokens: 30, totalTokens: 1_230 })!,
  );
  stream.finish("stop");

  const messages = applyAgentParts([], events);
  const totalInput = messages.reduce((sum, item) => sum + item.usage.input, 0);
  const totalOutput = messages.reduce((sum, item) => sum + item.usage.output, 0);
  const totalTokens = messages.reduce((sum, item) => sum + item.usage.totalTokens, 0);
  expect(totalInput).toBe(2_200);
  expect(totalOutput).toBe(50);
  expect(totalTokens).toBe(2_250);
});

test("ACP runtime 拒绝手动压缩操作，避免向外部 CLI 发送空消息", async () => {
  const runtime = createAcpRuntime({
    providerId: "grok-build",
    agent: { command: "/bin/false", args: ["acp"], cwd: process.cwd() },
  });
  await expect(
    runtime.run({
      operation: "compact",
      roomDirectory: process.cwd(),
      messageId: "msg-1",
      text: "",
      config: { provider: "grok-build", model: "grok-4.7", apiKey: "" } as any,
      signal: new AbortController().signal,
      onAgentEvent: () => {},
    }),
  ).rejects.toThrow("不支持手动压缩");
});

test("filterCompanionInput 区分首次与增量去重并在事件变更时重送", () => {
  const received = new Map<string, string>();
  const eventA = { id: "a", text: "第一条", pendingAgent: true };
  const eventB = { id: "b", text: "第二条", pendingAgent: false };
  const envelope = (events: unknown[]) =>
    `${JSON.stringify({ scene: { id: "door" }, events })}\n请判断。`;

  const first = filterCompanionInput(envelope([eventA, eventB]), received);
  expect(JSON.parse(first.text.split("\n")[0]!)).toMatchObject({
    eventMode: "initial",
    events: [eventA, eventB],
  });
  expect(first.changes).toHaveLength(2);
  for (const [id, fp] of first.changes) received.set(id, fp);

  const second = filterCompanionInput(
    envelope([{ ...eventA, pendingAgent: false }, eventB]),
    received,
  );
  expect(JSON.parse(second.text.split("\n")[0]!)).toMatchObject({
    eventMode: "incremental",
    events: [{ ...eventA, pendingAgent: false }],
  });
  expect(second.changes).toHaveLength(1);
  expect(second.changes[0]![0]).toBe("a");

  expect(filterCompanionInput("普通补问文本", received)).toEqual({
    text: "普通补问文本",
    changes: [],
  });
});

test("AcpMcpBridge 支持动态工具源，tools/list 与 tools/call 始终读取最新工具集", async () => {
  const makeTool = (name: string): ToolDefinition<any, any, any> => ({
    name,
    label: name,
    description: `${name} tool`,
    parameters: Type.Object({}),
    execute: async () => ({ content: [{ type: "text", text: `ok:${name}` }], details: {} }),
  });
  let currentTools: ToolDefinition<any, any, any>[] = [makeTool("read")];
  const bridge = new AcpMcpBridge({
    tools: () => currentTools,
    onCall: async ({ id, name, arguments: args }) => {
      const tool = currentTools.find((item) => item.name === name);
      if (!tool) return { isError: true, content: [{ type: "text", text: "工具不存在" }] };
      return tool.execute(id, args, undefined, undefined, undefined as any);
    },
  });
  onTestFinished(() => bridge.close());
  const server = await bridge.start();
  expect(server && "type" in server && server.type === "http").toBe(true);
  if (!server || !("type" in server) || server.type !== "http")
    throw new Error("bridge 未返回 HTTP MCP 服务");
  const auth = server.headers.find(
    (header: { name: string }) => header.name === "Authorization",
  )!.value;
  const rpc = async (method: string, params?: unknown) => {
    const response = await fetch(server.url, {
      method: "POST",
      headers: { "content-type": "application/json", Authorization: auth },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });
    return (await response.json()) as any;
  };

  expect((await rpc("tools/list")).result.tools.map((t: any) => t.name)).toEqual(["read"]);
  currentTools = [makeTool("read"), makeTool("roll_dice")];
  expect((await rpc("tools/list")).result.tools.map((t: any) => t.name)).toEqual([
    "read",
    "roll_dice",
  ]);
  expect((await rpc("tools/call", { name: "roll_dice", arguments: {} })).result.content).toEqual([
    { type: "text", text: "ok:roll_dice" },
  ]);
  currentTools = [makeTool("read")];
  expect((await rpc("tools/list")).result.tools.map((t: any) => t.name)).toEqual(["read"]);
  expect((await rpc("tools/call", { name: "roll_dice", arguments: {} })).result.isError).toBe(true);
});

async function writeFakeAcpAgent(
  directory: string,
): Promise<{ scriptPath: string; logPath: string }> {
  const scriptPath = join(directory, "fake-acp-agent.ts");
  const logPath = join(directory, "fake-acp-log.jsonl");
  const script = `
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";

const logPath = ${JSON.stringify(logPath)};
let nextId = 1;
const mcpBySession = new Map<string, { url: string; auth: string }>();

async function callMcp(sessionId: string, method: string, params?: unknown) {
  const mcp = mcpBySession.get(sessionId);
  if (!mcp) return undefined;
  const res = await fetch(mcp.url, {
    method: "POST",
    headers: { "content-type": "application/json", Authorization: mcp.auth },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  return res.json();
}

function send(value: unknown) {
  process.stdout.write(JSON.stringify(value) + "\\n");
}

const rl = createInterface({ input: process.stdin });
rl.on("line", async (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentCapabilities: { loadSession: false, sessionCapabilities: {} },
      },
    });
    return;
  }
  if (msg.method === "session/new") {
    const sessionId = "sess-" + nextId++ + "-" + Math.random().toString(36).slice(2, 8);
    const server = msg.params?.mcpServers?.[0];
    if (server?.url) {
      const auth = server.headers?.find((h: any) => h.name === "Authorization")?.value ?? "";
      mcpBySession.set(sessionId, { url: server.url, auth });
    }
    const tools = await callMcp(sessionId, "tools/list");
    appendFileSync(logPath, JSON.stringify({ type: "new", sessionId, tools: tools?.result?.tools?.map((t: any) => t.name) ?? [] }) + "\\n");
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId } });
    return;
  }
  if (msg.method === "session/prompt") {
    const sessionId = msg.params.sessionId;
    const text = msg.params.prompt?.[0]?.text ?? "";
    let diceResult: unknown;
    let toolsAfter: string[] | undefined;
    if (text.includes("__TEST_ROLL_DICE__")) {
      toolsAfter = (await callMcp(sessionId, "tools/list"))?.result?.tools?.map((t: any) => t.name);
      diceResult = (await callMcp(sessionId, "tools/call", {
        name: "roll_dice",
        arguments: { expression: "1d20", reason: "test" },
      }))?.result;
    }
    appendFileSync(logPath, JSON.stringify({ type: "prompt", sessionId, text, toolsAfter, diceResult }) + "\\n");
    if (text.includes("__TEST_FAIL__")) {
      send({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: "400 bad request" } });
      return;
    }
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: {
            type: "text",
            text: text.includes("__COMPANION__")
              ? "<message silent>\\n</message>"
              : "<message narrator>\\n已收到。\\n</message>",
          },
        },
      },
    });
    send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
  }
});
`;
  await writeFile(scriptPath, script, "utf8");
  return { scriptPath, logPath };
}

test("ACP 队友复用会话按指纹增量去重、失败不提交、新建会话重发全量并保留完整回放记录", async () => {
  const source = await createTestModule();
  onTestFinished(source.cleanup);
  const room = await createSession(source.sessions, source.modulePath, "ACP 队友增量测试");
  const roomDirectory = join(source.sessions, room.id);
  const { scriptPath, logPath } = await writeFakeAcpAgent(roomDirectory);
  const runtime = createAcpRuntime({
    providerId: "fake-acp",
    agent: { command: process.execPath, args: [scriptPath], cwd: roomDirectory },
  });
  onTestFinished(() => runtime.closeRoom!(roomDirectory));

  const companionId = randomUUID();
  const makeEvent = (id: string, pendingAgent = false) => ({
    id,
    text: `事件-${id}`,
    pendingAgent,
  });
  const envelope = (events: unknown[], tag = "") =>
    `${JSON.stringify({ scene: { id: "door" }, events })}\n__COMPANION__${tag}`;
  const runTurn = (events: unknown[], tag = "") =>
    runtime.run({
      roomDirectory,
      messageId: randomUUID(),
      text: envelope(events, tag),
      config: { provider: "fake-acp", model: "fake-model" },
      companion: { id: companionId, personality: "冷静的队友" },
      signal: new AbortController().signal,
      onAgentEvent: () => {},
    });
  const readPrompts = async () =>
    (await readFile(logPath, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line))
      .filter((entry) => entry.type === "prompt");
  const parseEnvelope = (prompt: string) => {
    const marker = "## 当前输入\n";
    const idx = prompt.lastIndexOf(marker);
    return JSON.parse(prompt.slice(idx + marker.length).split("\n")[0]!);
  };

  await runTurn([makeEvent("a", true), makeEvent("b")]);
  let prompts = await readPrompts();
  expect(parseEnvelope(prompts[0].text)).toMatchObject({
    eventMode: "initial",
    events: [makeEvent("a", true), makeEvent("b")],
  });

  const savedPath = join(roomDirectory, "agent", `acp-${companionId}.json`);
  const savedAfterFirst = JSON.parse(await readFile(savedPath, "utf8"));
  expect(savedAfterFirst.companionEventReceipts).toHaveLength(2);
  expect(savedAfterFirst.prompts[0]).toContain("事件-a");
  expect(savedAfterFirst.prompts[0]).toContain("事件-b");

  await runTurn([makeEvent("a", true), makeEvent("b"), makeEvent("c")]);
  prompts = await readPrompts();
  expect(parseEnvelope(prompts[1].text)).toMatchObject({
    eventMode: "incremental",
    events: [makeEvent("c")],
  });
  expect(JSON.parse(await readFile(savedPath, "utf8")).prompts[2]).toContain("事件-a");

  await expect(
    runTurn(
      [makeEvent("a", true), makeEvent("b"), makeEvent("c"), makeEvent("d")],
      "__TEST_FAIL__",
    ),
  ).rejects.toThrow();
  expect(JSON.parse(await readFile(savedPath, "utf8")).companionEventReceipts).toHaveLength(3);

  await runTurn([makeEvent("a", true), makeEvent("b"), makeEvent("c"), makeEvent("d")]);
  prompts = await readPrompts();
  expect(parseEnvelope(prompts[3].text)).toMatchObject({
    eventMode: "incremental",
    events: [makeEvent("d")],
  });

  // 关闭后 fake agent 不支持 resume/load，将重建会话并全量重发 initial 事件。
  await runtime.closeRoom!(roomDirectory);
  await runTurn([makeEvent("a"), makeEvent("b"), makeEvent("c"), makeEvent("d")]);
  prompts = await readPrompts();
  expect(prompts[4].sessionId).not.toBe(prompts[0].sessionId);
  expect(parseEnvelope(prompts[4].text)).toMatchObject({
    eventMode: "initial",
    events: [makeEvent("a"), makeEvent("b"), makeEvent("c"), makeEvent("d")],
  });
});

test("ACP 分离 hostChat 落盘文件、开场暴露但禁止掷骰且正式回合可掷骰、资料索引按变更增量附带", async () => {
  const source = await createTestModule();
  onTestFinished(source.cleanup);
  const room = await createSession(source.sessions, source.modulePath, "ACP 主持隔离测试");
  const roomDirectory = join(source.sessions, room.id);
  const { scriptPath, logPath } = await writeFakeAcpAgent(roomDirectory);
  const runtime = createAcpRuntime({
    providerId: "fake-acp",
    agent: { command: process.execPath, args: [scriptPath], cwd: roomDirectory },
  });
  onTestFinished(() => runtime.closeRoom!(roomDirectory));

  let diceCalls = 0;
  const runHost = (text: string, options: { hostChat?: boolean; allowDice?: boolean } = {}) =>
    runtime.run({
      roomDirectory,
      messageId: randomUUID(),
      text,
      hostChat: options.hostChat,
      config: { provider: "fake-acp", model: "fake-model" },
      signal: new AbortController().signal,
      rollDice: options.allowDice
        ? async () => {
            diceCalls++;
            return { kind: "dice", dice: { total: 17 } } as any;
          }
        : undefined,
      onAgentEvent: () => {},
    });
  const readLog = async () =>
    (await readFile(logPath, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));

  // 第 1 轮：正式游戏开场（不传 rollDice），roll_dice 应已在工具列表但调用会被拒绝。
  await runHost("开场初始化 __TEST_ROLL_DICE__", { allowDice: false });
  const gameSavedPath = join(roomDirectory, "agent", "acp-host.json");
  const chatSavedPath = join(roomDirectory, "agent", "acp-host-chat.json");
  const gameSavedFirst = JSON.parse(await readFile(gameSavedPath, "utf8"));
  expect(gameSavedFirst.folderIndexHash).toBeTruthy();

  let log = await readLog();
  expect(log[0].type).toBe("new");
  expect(log[0].tools).toContain("roll_dice");
  expect(log[1].diceResult?.isError).toBe(true);
  expect(diceCalls).toBe(0);

  // 第 2 轮：hostChat 写入独立 acp-host-chat.json，不覆盖正式游戏会话 ID。
  await runHost("规则问题", { hostChat: true });
  const chatSaved = JSON.parse(await readFile(chatSavedPath, "utf8"));
  expect(chatSaved.sessionId).not.toBe(gameSavedFirst.sessionId);
  expect(JSON.parse(await readFile(gameSavedPath, "utf8")).sessionId).toBe(
    gameSavedFirst.sessionId,
  );

  // 第 3 轮：正式游戏普通回合（传 rollDice），复用会话且成功掷骰，未变更资料索引不重复附带。
  await runHost("探索门口 __TEST_ROLL_DICE__", { allowDice: true });
  log = await readLog();
  const gameTurn2 = log.filter(
    (entry) => entry.type === "prompt" && entry.sessionId === gameSavedFirst.sessionId,
  )[1];
  expect(gameTurn2.toolsAfter).toContain("roll_dice");
  expect(gameTurn2.diceResult?.isError).toBeFalsy();
  expect(diceCalls).toBe(1);
  expect(gameTurn2.text).not.toContain("## 本局资料索引");

  // 第 4 轮：新增文档后，复用会话仅把最新资料索引增量附带到本轮输入。
  await mkdir(join(roomDirectory, "game", "物品"), { recursive: true });
  await writeFile(
    join(roomDirectory, "game", "物品", "新纸条.json"),
    JSON.stringify({ name: "新纸条" }),
    "utf8",
  );
  await runHost("继续调查", { allowDice: true });
  log = await readLog();
  const gameTurn3 = log.filter(
    (entry) => entry.type === "prompt" && entry.sessionId === gameSavedFirst.sessionId,
  )[2];
  expect(gameTurn3.text).toContain("新纸条");
  const updatedHash = JSON.parse(await readFile(gameSavedPath, "utf8")).folderIndexHash;
  expect(updatedHash).not.toBe(gameSavedFirst.folderIndexHash);

  // 第 5 轮：再次无变更，不再重复附带资料索引。
  await runHost("再看一眼", { allowDice: true });
  log = await readLog();
  const gameTurn4 = log.filter(
    (entry) => entry.type === "prompt" && entry.sessionId === gameSavedFirst.sessionId,
  )[3];
  expect(gameTurn4.text).not.toContain("新纸条");
});

test("extractAcpPromptMetrics 与 mapSessionUpdate 正确解析 Grok Build _meta 用量与当前上下文", () => {
  const grokResponse = {
    stopReason: "end_turn",
    _meta: {
      totalTokens: 22_864,
      modelId: "grok-4.7",
      inputTokens: 84_034,
      outputTokens: 1_085,
      cachedReadTokens: 62_464,
      reasoningTokens: 711,
      usage: {
        inputTokens: 84_034,
        outputTokens: 1_085,
        totalTokens: 85_119,
        cachedReadTokens: 62_464,
        cacheCreationTokens: 0,
        reasoningTokens: 711,
        modelCalls: 4,
        numTurns: 4,
      },
    },
  };
  const extracted = extractAcpPromptMetrics(grokResponse);
  expect(extracted.contextTokens).toBe(22_864);
  expect(extracted.usage).toEqual({
    input: 21_570,
    output: 1_085,
    cacheRead: 62_464,
    cacheWrite: 0,
    reasoning: 711,
    totalTokens: 85_119,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  });

  // 通知顶层 _meta.totalTokens 也能实时同步为当前上下文占用
  const usedList: number[] = [];
  const stream = eventStream(
    () => {},
    "grok-build",
    "grok-4.7",
    mapSessionUpdate,
    undefined,
    undefined,
    {
      text: true,
      preambleMode: "narrative",
      onContextTokens: (used) => usedList.push(used),
    },
  );
  stream.accept({
    update: { sessionUpdate: "available_commands_update", availableCommands: [] },
    _meta: { totalTokens: 22_864 },
  });
  expect(usedList).toEqual([22_864]);
});

test("parseAcpModels 解析 supportsFast，selectAcpModel 切换快速模式与推理强度且避免重复下发", async () => {
  const models = parseAcpModels([
    {
      modelId: "grok-fast",
      name: "Grok Fast",
      _meta: {
        supportsReasoningEffort: true,
        modelOptions: [
          {
            id: "fast",
            name: "Speed",
            kind: "boolean",
            values: [
              { value: "false", name: "Standard" },
              { value: "true", name: "Fast" },
            ],
          },
        ],
      },
    },
    {
      modelId: "grok-std",
      name: "Grok Standard",
      _meta: {
        modelOptions: [{ id: "other", name: "Other" }],
      },
    },
  ]);
  expect(models).toEqual([
    { id: "grok-fast", name: "Grok Fast", reasoning: true, supportsFast: true },
    { id: "grok-std", name: "Grok Standard" },
  ]);

  const calls: Array<[string, string, string]> = [];
  const connection = {
    setConfigOption: async (sessionId: string, configId: string, value: string) => {
      calls.push([sessionId, configId, value]);
    },
  } as any;
  const session = {
    configOptions: [
      {
        id: "model",
        type: "select",
        currentValue: "grok-fast",
        options: [{ value: "grok-fast", name: "Grok Fast" }],
      },
      {
        id: "thought_level",
        category: "thought_level",
        type: "select",
        currentValue: "low",
        options: [
          { value: "low", name: "Low" },
          { value: "high", name: "High" },
        ],
      },
      {
        id: "fast",
        name: "Speed",
        type: "select",
        currentValue: "false",
        options: [
          { value: "false", name: "Standard" },
          { value: "true", name: "Fast" },
        ],
      },
    ],
  };
  const signal = new AbortController().signal;

  await selectAcpModel(connection, "s1", session, "grok-fast", undefined, true, signal);
  expect(calls).toEqual([["s1", "fast", "true"]]);
  // 重复选择相同配置不重复下发
  await selectAcpModel(connection, "s1", session, "grok-fast", undefined, true, signal);
  expect(calls).toEqual([["s1", "fast", "true"]]);
  // 切回标准模式并调整推理强度
  await selectAcpModel(connection, "s1", session, "grok-fast", "high", false, signal);
  expect(calls).toEqual([
    ["s1", "fast", "true"],
    ["s1", "thought_level", "high"],
    ["s1", "fast", "false"],
  ]);
  // undefined 也应将已开启的快速模式切回标准
  await selectAcpModel(connection, "s1", session, "grok-fast", "high", true, signal);
  await selectAcpModel(connection, "s1", session, "grok-fast", "high", undefined, signal);
  expect(calls.slice(-2)).toEqual([
    ["s1", "fast", "true"],
    ["s1", "fast", "false"],
  ]);

  // 兼容 category: "speed" / standard / fast 取值
  const speedCalls: Array<[string, string]> = [];
  const speedSession = {
    configOptions: [
      {
        id: "speed",
        category: "speed",
        type: "select",
        currentValue: "standard",
        options: [
          { value: "standard", name: "Standard" },
          { value: "fast", name: "Fast" },
        ],
      },
    ],
  };
  await selectAcpModel(
    {
      setConfigOption: async (_sid: string, cid: string, val: string) => {
        speedCalls.push([cid, val]);
      },
    } as any,
    "s2",
    speedSession,
    "grok-fast",
    "off",
    true,
    signal,
  );
  await selectAcpModel(
    {
      setConfigOption: async (_sid: string, cid: string, val: string) => {
        speedCalls.push([cid, val]);
      },
    } as any,
    "s2",
    speedSession,
    "grok-fast",
    "off",
    false,
    signal,
  );
  expect(speedCalls).toEqual([
    ["speed", "fast"],
    ["speed", "standard"],
  ]);
});

test("ACP 端到端新建会话开启快速模式，并在复用会话时动态切换 fast 与 thinkingLevel 不重建 sessionId", async () => {
  const source = await createTestModule();
  onTestFinished(source.cleanup);
  const room = await createSession(source.sessions, source.modulePath, "ACP 快速模式测试");
  const roomDirectory = join(source.sessions, room.id);
  const scriptPath = join(roomDirectory, "fake-fast-acp.ts");
  const logPath = join(roomDirectory, "fake-fast-acp-log.jsonl");
  await writeFile(
    scriptPath,
    `
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
const logPath = ${JSON.stringify(logPath)};
let nextId = 1;
const send = (value: unknown) => process.stdout.write(JSON.stringify(value) + "\\n");
const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: false, sessionCapabilities: {} } } });
    return;
  }
  if (msg.method === "session/new") {
    const sessionId = "fast-sess-" + nextId++;
    appendFileSync(logPath, JSON.stringify({ type: "new", sessionId }) + "\\n");
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        sessionId,
        configOptions: [
          { id: "model", type: "select", currentValue: "grok-4", options: [{ value: "grok-4", name: "Grok 4" }] },
          { id: "thought_level", category: "thought_level", type: "select", currentValue: "medium", options: [{ value: "low", name: "Low" }, { value: "medium", name: "Medium" }, { value: "high", name: "High" }] },
          { id: "fast", name: "Speed", type: "select", currentValue: "false", options: [{ value: "false", name: "Standard" }, { value: "true", name: "Fast" }] },
        ],
      },
    });
    return;
  }
  if (msg.method === "session/set_config_option") {
    appendFileSync(logPath, JSON.stringify({ type: "config", sessionId: msg.params.sessionId, configId: msg.params.configId, value: msg.params.value }) + "\\n");
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
    return;
  }
  if (msg.method === "session/prompt") {
    appendFileSync(logPath, JSON.stringify({ type: "prompt", sessionId: msg.params.sessionId }) + "\\n");
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: { sessionId: msg.params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "<message narrator>\\n收到。\\n</message>" } } },
    });
    send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
  }
});
`,
    "utf8",
  );
  const runtime = createAcpRuntime({
    providerId: "fake-acp",
    agent: { command: process.execPath, args: [scriptPath], cwd: roomDirectory },
  });
  onTestFinished(() => runtime.closeRoom!(roomDirectory));

  const run = (thinkingLevel?: "low" | "medium" | "high", fast?: boolean) =>
    runtime.run({
      roomDirectory,
      messageId: randomUUID(),
      text: "测试",
      config: { provider: "fake-acp", model: "grok-4", thinkingLevel, fast },
      signal: new AbortController().signal,
      onAgentEvent: () => {},
    });

  await run("high", true);
  await run("low", false);
  await run("low", true);

  const entries = (await readFile(logPath, "utf8"))
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  expect(entries.filter((entry) => entry.type === "new")).toHaveLength(1);
  const sessionId = entries[0].sessionId;
  expect(entries.filter((entry) => entry.type === "prompt").map((e) => e.sessionId)).toEqual([
    sessionId,
    sessionId,
    sessionId,
  ]);
  expect(entries.filter((entry) => entry.type === "config")).toEqual([
    { type: "config", sessionId, configId: "thought_level", value: "high" },
    { type: "config", sessionId, configId: "fast", value: "true" },
    { type: "config", sessionId, configId: "thought_level", value: "low" },
    { type: "config", sessionId, configId: "fast", value: "false" },
    { type: "config", sessionId, configId: "fast", value: "true" },
  ]);
});
