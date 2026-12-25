import type { AssistantMessage } from "@earendil-works/pi-ai";

import {
  publicAssistantSchema,
  type AgentRun,
  type ChatEvent,
  type ChatMessage,
  type PublicAgentEvent,
} from "./game";

/** 严格公开投影：只传递正文和显式允许的工具，不传递思考、签名或供应商私有字段。 */
export function publicAssistant(
  message: AssistantMessage,
  options: { text?: boolean; toolNames?: ReadonlySet<string> } = {},
) {
  const { text = true, toolNames = new Set<string>() } = options;
  const content: AssistantMessage["content"] = [];
  for (const part of message.content) {
    if (text && part.type === "text") content.push({ type: "text", text: part.text });
    else if (part.type === "toolCall" && toolNames.has(part.name))
      content.push({
        type: "toolCall",
        id: part.id,
        name: part.name,
        arguments: part.arguments,
      });
  }
  return publicAssistantSchema.parse({
    ...message,
    content,
  });
}

export function publicAssistantText(message: AssistantMessage): string {
  let text = "";
  for (const part of message.content) {
    if (part.type === "text") text += part.text;
  }
  return text;
}

export function chatText(message: ChatMessage): string {
  if (message.kind === "message" || message.kind === "scripted") return message.text;

  if (message.kind === "card") {
    if (message.card.type === "ready")
      return message.status === "complete" ? "已准备" : "准备好了吗？";
    if (message.card.type === "start") return message.card.selectedId ? `已选择开局` : "请选择开局";
    if (message.card.type === "companions") {
      if (message.card.stage === "complete")
        return message.card.selected?.length
          ? `同行队友：${message.card.selected.map((character) => character.name).join("、")}`
          : "独自开始冒险";
      return message.card.stage === "prompt" ? "要添加 AI 队友，一起冒险吗？" : "选择 AI 队友";
    }
    return message.card.selectedLabel ? `已选择${message.card.selectedLabel}` : "请选择你的角色";
  }
  if (message.kind === "dice")
    return `${message.dice.expression}: ${message.dice.total ?? "等待掷骰"}`;
  return "";
}

export function applyAgentParts(
  messages: AssistantMessage[],
  events: PublicAgentEvent[],
): AssistantMessage[] {
  const next = [...messages];
  for (const event of events) {
    if (event.type === "message_start") {
      if (event.messageIndex !== next.length) throw new Error("agent 消息顺序不连续");
      next.push(structuredClone(event.message));
      continue;
    }
    const message = next[event.messageIndex];
    if (!message) throw new Error("缺少 agent 消息起点");
    if (event.type === "usage") {
      next[event.messageIndex] = { ...message, usage: structuredClone(event.usage) };
      continue;
    }
    if (event.type === "message_end") {
      next[event.messageIndex] = structuredClone(event.message);
      continue;
    }
    const content = [...message.content];
    if (event.type === "text_start") {
      if (event.contentIndex !== content.length) throw new Error("文本块顺序不连续");
      content.push({ type: "text", text: "" });
    } else if (
      event.type === "toolcall_start" ||
      event.type === "toolcall_delta" ||
      event.type === "toolcall_end"
    ) {
      if (event.type === "toolcall_start") {
        if (event.contentIndex !== content.length) throw new Error("工具块顺序不连续");
        content.push(structuredClone(event.toolCall));
      } else {
        const part = content[event.contentIndex];
        if (part?.type !== "toolCall") throw new Error("缺少工具块起点");
        content[event.contentIndex] = structuredClone(event.toolCall);
      }
    } else {
      const part = content[event.contentIndex];
      if (part?.type !== "text") throw new Error("缺少文本块起点");
      content[event.contentIndex] = {
        type: "text",
        text: event.type === "text_delta" ? part.text + event.delta : event.content,
      };
    }
    next[event.messageIndex] = { ...message, content };
  }
  return next;
}

export function applyChatEvent(messages: ChatMessage[], event: ChatEvent): ChatMessage[] {
  if (event.type !== "message") return messages;
  const id = event.message.id;
  const existing = messages.find((message) => message.id === id);
  if (existing && existing.revision > event.message.revision) return messages;
  return [...messages.filter((message) => message.id !== id), event.message].sort(
    (a, b) => a.sequence - b.sequence,
  );
}

/** 已有运行记录索引的调用方直接传入目标，复用版本和回合校验。 */
export function applyRunEvent(
  existing: AgentRun | undefined,
  event: Extract<ChatEvent, { type: "agent" }>,
): AgentRun {
  if (!existing) throw new Error("需要读取运行快照");
  if (event.revision <= existing.revision) return existing;
  if (existing.attemptId !== event.attemptId || event.revision !== existing.revision + 1)
    throw new Error("需要同步运行快照");
  return {
    ...existing,
    revision: event.revision,
    agentMessages: applyAgentParts(existing.agentMessages, event.events),
  };
}
