import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

import type { AgentDetail } from "../../shared/agent-details";
import {
  companionInstructions,
  companionWithdrawalSchema,
  parseCompanionOutput,
} from "../../shared/companion";
import { diceOptionsSchema } from "../../shared/dice";
import { publicAssistantSchema, type PublicAgentEvent } from "../../shared/game";
import { identityIdSchema } from "../../shared/identity";
import { NoCompanionResponseError, type Runtime } from "../game/chat/types";
import { readRoomSettings } from "../sessions/room-settings";
import { AcpClientConnection, parseAcpModels, type AcpAgentCommand } from "./acp-client";
import { AcpMcpBridge } from "./acp-mcp-bridge";
import { createCompanionDocumentTools } from "./companion-document-tools";
import { filterCompanionInput } from "./companion-input";
import { ContextSubscriptions } from "./context-subscriptions";
import { createGameTools } from "./game-tools";
import {
  hashFolderIndex,
  readOpeningBackground,
  readHostPrompt,
  readFolderIndex,
  roomResources,
} from "./pi-runtime";

interface SavedAcpSession {
  sessionId: string;
  cwd: string;
  provider: string;
  model: string;
  prompts: string[];
  companionEventReceipts?: [string, string][];
  folderIndexHash?: string;
}

type AssistantUsage = Extract<PublicAgentEvent, { type: "usage" }>["usage"];

function finiteNonNegative(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function emptyUsage(): AssistantUsage {
  return {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
}

function mergeUsage(base: AssistantUsage, delta: AssistantUsage): AssistantUsage {
  const reasoning = (base.reasoning ?? 0) + (delta.reasoning ?? 0);
  return {
    input: base.input + delta.input,
    output: base.output + delta.output,
    cacheRead: base.cacheRead + delta.cacheRead,
    cacheWrite: base.cacheWrite + delta.cacheWrite,
    totalTokens: base.totalTokens + delta.totalTokens,
    ...(reasoning > 0 ? { reasoning } : {}),
    cost: {
      input: base.cost.input + delta.cost.input,
      output: base.cost.output + delta.cost.output,
      cacheRead: base.cost.cacheRead + delta.cost.cacheRead,
      cacheWrite: base.cost.cacheWrite + delta.cost.cacheWrite,
      total: base.cost.total + delta.cost.total,
    },
  };
}

/**
 * 将 ACP PromptResponse.usage（及 Grok Build 等 agent 的 _meta.usage）归一化为 TARP 统一用量结构。
 * 部分 ACP agent 的 inputTokens 已包含缓存读取/写入，通过与 totalTokens 对照避免重复计入缓存。
 */
export function normalizeAcpUsage(
  raw:
    | {
        inputTokens?: unknown;
        input_tokens?: unknown;
        outputTokens?: unknown;
        output_tokens?: unknown;
        cachedReadTokens?: unknown;
        cache_read_input_tokens?: unknown;
        cachedWriteTokens?: unknown;
        cacheCreationTokens?: unknown;
        cache_creation_input_tokens?: unknown;
        thoughtTokens?: unknown;
        reasoningTokens?: unknown;
        reasoning_tokens?: unknown;
        totalTokens?: unknown;
        total_tokens?: unknown;
      }
    | null
    | undefined,
  costUsd = 0,
): AssistantUsage | undefined {
  const rawInput = finiteNonNegative(raw?.inputTokens ?? raw?.input_tokens) ?? 0;
  const output = finiteNonNegative(raw?.outputTokens ?? raw?.output_tokens) ?? 0;
  const cacheRead = finiteNonNegative(raw?.cachedReadTokens ?? raw?.cache_read_input_tokens) ?? 0;
  const cacheWrite =
    finiteNonNegative(
      raw?.cachedWriteTokens ?? raw?.cacheCreationTokens ?? raw?.cache_creation_input_tokens,
    ) ?? 0;
  const reasoning =
    finiteNonNegative(raw?.thoughtTokens ?? raw?.reasoningTokens ?? raw?.reasoning_tokens) ?? 0;
  const rawTotal = finiteNonNegative(raw?.totalTokens ?? raw?.total_tokens) ?? 0;
  const safeCost = finiteNonNegative(costUsd) ?? 0;

  if (
    rawInput === 0 &&
    output === 0 &&
    cacheRead === 0 &&
    cacheWrite === 0 &&
    reasoning === 0 &&
    rawTotal === 0 &&
    safeCost === 0
  )
    return undefined;

  const cacheTotal = cacheRead + cacheWrite;
  let input = rawInput;
  if (cacheTotal > 0 && rawInput >= cacheTotal && rawTotal > 0) {
    const separateDiff = Math.min(
      Math.abs(rawInput + cacheTotal + output - rawTotal),
      Math.abs(rawInput + cacheTotal + output + reasoning - rawTotal),
    );
    const inclusiveDiff = Math.min(
      Math.abs(rawInput + output - rawTotal),
      Math.abs(rawInput + output + reasoning - rawTotal),
    );
    if (inclusiveDiff < separateDiff) input = Math.max(0, rawInput - cacheTotal);
  }
  const totalTokens = rawTotal > 0 ? rawTotal : input + output + cacheRead + cacheWrite + reasoning;
  return {
    input,
    output,
    cacheRead,
    cacheWrite,
    totalTokens,
    ...(reasoning > 0 ? { reasoning } : {}),
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: safeCost },
  };
}

/**
 * 从 ACP PromptResponse 提取本轮累计用量与当前上下文占用：
 * - 标准 ACP：顶层 `response.usage`
 * - Grok Build ACP：`response._meta.usage`（整轮累计消耗）+ `response._meta.totalTokens`（当前上下文占用）
 */
export function extractAcpPromptMetrics(response: any): {
  usage?: AssistantUsage;
  contextTokens?: number;
} {
  const meta =
    response?._meta && typeof response._meta === "object"
      ? (response._meta as Record<string, unknown>)
      : undefined;
  const metaUsage =
    meta?.usage && typeof meta.usage === "object"
      ? (meta.usage as Record<string, unknown>)
      : undefined;
  const usage =
    normalizeAcpUsage(response?.usage) ?? normalizeAcpUsage(metaUsage) ?? normalizeAcpUsage(meta);
  const contextTokens =
    finiteNonNegative(meta?.contextTokens) ??
    (metaUsage ? finiteNonNegative(meta?.totalTokens) : undefined);
  return {
    ...(usage ? { usage } : {}),
    ...(contextTokens !== undefined ? { contextTokens } : {}),
  };
}

function resolveAcpModelContextWindow(
  initialize: any,
  sessionInfo: any,
  modelId: string,
): number | undefined {
  const models = [
    ...parseAcpModels(initialize?._meta?.modelState?.availableModels),
    ...parseAcpModels(sessionInfo?.models?.availableModels),
  ];
  const exact = models.find((item) => item.id === modelId && item.contextWindow);
  if (exact?.contextWindow) return exact.contextWindow;
  const matched = models
    .filter((item) => item.contextWindow && modelId.startsWith(`${item.id}-`))
    .sort((left, right) => right.id.length - left.id.length)[0];
  return matched?.contextWindow;
}

function assistantMessage(provider: string, model: string) {
  return publicAssistantSchema.parse({
    role: "assistant",
    content: [],
    api: "tarp-acp",
    provider,
    model,
    usage: emptyUsage(),
    stopReason: "pending",
    timestamp: Date.now(),
  });
}

async function saveJson(path: string, value: unknown): Promise<void> {
  const temporary = `${path}.${process.pid}.tmp`;
  await writeFile(temporary, `${JSON.stringify(value)}\n`, { mode: 0o600 });
  await rename(temporary, path);
}

function isReceiptEntry(entry: unknown): entry is [string, string] {
  return (
    Array.isArray(entry) &&
    entry.length === 2 &&
    typeof entry[0] === "string" &&
    typeof entry[1] === "string"
  );
}

async function readSaved(path: string): Promise<SavedAcpSession | undefined> {
  try {
    const value: unknown = JSON.parse(await readFile(path, "utf8"));
    if (!value || typeof value !== "object") return undefined;
    const item = value as Partial<SavedAcpSession>;
    if (
      typeof item.sessionId !== "string" ||
      typeof item.cwd !== "string" ||
      typeof item.provider !== "string" ||
      typeof item.model !== "string" ||
      !Array.isArray(item.prompts) ||
      item.prompts.some((prompt) => typeof prompt !== "string")
    )
      return undefined;
    const companionEventReceipts = Array.isArray(item.companionEventReceipts)
      ? item.companionEventReceipts.filter(isReceiptEntry)
      : undefined;
    const folderIndexHash =
      typeof item.folderIndexHash === "string" ? item.folderIndexHash : undefined;
    return {
      sessionId: item.sessionId,
      cwd: item.cwd,
      provider: item.provider,
      model: item.model,
      prompts: item.prompts,
      ...(companionEventReceipts ? { companionEventReceipts } : {}),
      ...(folderIndexHash ? { folderIndexHash } : {}),
    };
  } catch {
    return undefined;
  }
}

// ACP agent 进程的构造串行化，避免多个房间同时启动时竞争本地 CLI 资源。
let connectionConstruction = Promise.resolve();
async function createSerializedConnection(agent: AcpAgentCommand): Promise<AcpClientConnection> {
  const task = connectionConstruction.then(() => new AcpClientConnection(agent));
  connectionConstruction = task.then(
    () => undefined,
    () => undefined,
  );
  return task;
}

function mapAcpToolStatus(status: unknown): AgentDetail["status"] {
  if (status === "completed") return "complete";
  if (status === "failed") return "failed";
  return "running";
}

function formatAcpDetailValue(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed || undefined;
  }
  try {
    const json = JSON.stringify(value, null, 2);
    return json && json !== "{}" ? json : undefined;
  } catch {
    return String(value);
  }
}

function formatAcpToolContent(content: unknown): string | undefined {
  if (!Array.isArray(content)) return undefined;
  const parts: string[] = [];
  for (const item of content) {
    if (!item || typeof item !== "object") continue;
    const record = item as Record<string, unknown>;
    if (record.type === "content" && record.content && typeof record.content === "object") {
      const inner = record.content as Record<string, unknown>;
      if (inner.type === "text" && typeof inner.text === "string" && inner.text.trim())
        parts.push(inner.text.trim());
    } else if (record.type === "diff" && typeof record.path === "string") {
      parts.push(`[diff: ${record.path}]`);
    }
  }
  return parts.length ? parts.join("\n") : undefined;
}

export function mapSessionUpdate(notification: any): Array<any> {
  const update = notification.update;
  const metaContextTokens =
    update.sessionUpdate !== "usage_update"
      ? finiteNonNegative(notification?._meta?.totalTokens)
      : undefined;
  const metaUsageActivities =
    metaContextTokens !== undefined && metaContextTokens > 0
      ? [{ type: "usage", used: metaContextTokens }]
      : [];
  switch (update.sessionUpdate) {
    case "agent_message_chunk":
      return [
        ...(update.content?.type === "text"
          ? [{ type: "text", delta: update.content.text, messageId: update.messageId ?? undefined }]
          : []),
        ...metaUsageActivities,
      ];
    case "agent_thought_chunk":
      return [
        ...(update.content?.type === "text"
          ? [
              {
                type: "thought",
                delta: update.content.text,
                messageId: update.messageId ?? undefined,
              },
            ]
          : []),
        ...metaUsageActivities,
      ];
    case "tool_call":
    case "tool_call_update": {
      const isUpdate = update.sessionUpdate === "tool_call_update";
      const toolCallId = String(update.toolCallId ?? update.title ?? "tool");
      const title =
        typeof update.title === "string" && update.title.trim()
          ? update.title.trim()
          : isUpdate
            ? undefined
            : toolCallId;
      const status = update.status !== undefined ? mapAcpToolStatus(update.status) : undefined;
      const output = formatAcpDetailValue(update.rawOutput) ?? formatAcpToolContent(update.content);
      return [
        {
          type: isUpdate ? "tool_update" : "tool",
          toolCallId,
          title,
          status: status ?? (isUpdate ? undefined : "running"),
          arguments: formatAcpDetailValue(update.rawInput),
          result: status === "complete" ? output : undefined,
          error: status === "failed" ? output : undefined,
        },
        ...metaUsageActivities,
      ];
    }
    case "usage_update": {
      const used = finiteNonNegative(update.used);
      const size =
        typeof update.size === "number" && Number.isFinite(update.size) && update.size > 0
          ? update.size
          : undefined;
      const currency =
        typeof update.cost?.currency === "string" ? update.cost.currency.trim().toUpperCase() : "";
      const costAmount =
        !currency || currency === "USD" ? finiteNonNegative(update.cost?.amount) : undefined;
      if (used === undefined && size === undefined && costAmount === undefined) return [];
      return [{ type: "usage", used, size, costAmount }];
    }
    default:
      return metaUsageActivities;
  }
}

const ACP_RETRY_DELAYS_MS = [2_000, 4_000] as const;

/** 只重试尚未产生任何 ACP 输出的瞬时请求错误，避免重复工具副作用。 */
export function shouldRetryAcpPrompt(
  error: unknown,
  options: { aborted: boolean; connectionClosed: boolean; emitted: boolean },
): boolean {
  if (options.aborted || options.connectionClosed || options.emitted) return false;
  const message = error instanceof Error ? error.message : String(error);
  return !/(401|403|unauthori[sz]ed|forbidden|permission|quota|rate\s*limit|unsupported|invalid|context|refus|cancel|\b400\b|\b404\b|\b409\b|\b422\b)/i.test(
    message,
  );
}

function waitForAcpRetry(milliseconds: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout>;
    const cleanup = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", abort);
    };
    const finish = () => {
      cleanup();
      resolve();
    };
    const abort = () => {
      cleanup();
      reject(new DOMException("The operation was aborted", "AbortError"));
    };
    timer = setTimeout(finish, milliseconds);
    if (signal.aborted) {
      clearTimeout(timer);
      reject(new DOMException("The operation was aborted", "AbortError"));
      return;
    }
    signal.addEventListener("abort", abort, { once: true });
  });
}

export async function selectAcpModel(
  connection: AcpClientConnection,
  sessionId: string,
  session: any,
  modelId: string,
  thinkingLevel: string | undefined,
  fast: boolean | undefined,
  signal: AbortSignal,
): Promise<void> {
  const option = session?.configOptions?.find(
    (item: any) => item.type === "select" && (item.category === "model" || item.id === "model"),
  );
  let effort = thinkingLevel === "off" ? undefined : thinkingLevel;
  if (option) {
    const values = option.options.flatMap((item: any) =>
      "options" in item ? item.options : [item],
    );
    const exact = values.find((item: any) => item.value === modelId);
    const base = exact
      ? exact
      : values
          .filter((item: any) => modelId.startsWith(`${item.value}-`))
          .sort((left: any, right: any) => right.value.length - left.value.length)[0];
    if (!base) throw new Error(`ACP agent 不支持模型：${modelId}`);
    if (option.currentValue !== base.value) {
      await connection.setConfigOption(sessionId, option.id, base.value, signal);
      option.currentValue = base.value;
    }
    if (!exact) effort = modelId.slice(base.value.length + 1);
  }
  if (effort) {
    const effortOption = session?.configOptions?.find(
      (item: any) =>
        item.type === "select" &&
        (item.category === "thought_level" || item.id === "thought_level"),
    );
    if (effortOption) {
      const effortValues = effortOption.options.flatMap((item: any) =>
        "options" in item ? item.options : [item],
      );
      if (
        effortValues.some((item: any) => item.value === effort) &&
        effortOption.currentValue !== effort
      ) {
        await connection.setConfigOption(sessionId, effortOption.id, effort, signal);
        effortOption.currentValue = effort;
      }
    }
  }
  const fastOption = session?.configOptions?.find(
    (item: any) =>
      item.type === "select" &&
      (item.id === "fast" || item.category === "speed" || item.id === "speed"),
  );
  if (fastOption && Array.isArray(fastOption.options)) {
    const fastValues = fastOption.options.flatMap((item: any) =>
      "options" in item ? item.options : [item],
    );
    const wantFast = fast === true;
    const target = wantFast
      ? fastValues.find((item: any) => item.value === "true" || item.value === "fast")
      : fastValues.find((item: any) => item.value === "false" || item.value === "standard");
    const shouldSwitch = wantFast
      ? Boolean(target) && fastOption.currentValue !== target.value
      : Boolean(target) &&
        (fastOption.currentValue === "true" || fastOption.currentValue === "fast");
    if (shouldSwitch && target) {
      await connection.setConfigOption(sessionId, fastOption.id, target.value, signal);
      fastOption.currentValue = target.value;
    }
  }
}

export interface AcpEventStreamOptions {
  /** 是否公开文本正文（默认 true）。 */
  readonly text?: boolean;
  /** 允许写入公开消息的工具名集合；为空时不向公开消息写入 toolCall。 */
  readonly toolNames?: ReadonlySet<string>;
  /**
   * 协议前置播报隔离模式：
   * - `narrative`（主持）：等待 `<message narrator>` / `<message npc>` 后再流式公开；工具前播报归入细节，无标签正常结束时兜底公开。
   * - `companion`（队友）：等待 `<message chat>` / `<message action>` / `<message silent>` 后再流式公开；无标签文本永不兜底公开。
   */
  readonly preambleMode?: "narrative" | "companion";
  /** 当前上下文已用 token 回调（来自 ACP usage_update.used）。 */
  readonly onContextTokens?: (tokens: number) => void;
  /** 将 ACP usage_update 的累计会话费用（USD）换算为本轮增量。 */
  readonly consumeSessionCost?: (cumulativeUsd: number) => number;
}

const narrativeMarkerPattern = /<message\s+(?:narrator\s*|npc(?:\s+[^>\r\n]*)?)>/u;
const companionMarkerPattern = /<message\s+(?:chat\s*|action\s*|silent\s*\/?)>/u;

function findProtocolMarkerStart(text: string, mode: "narrative" | "companion"): number {
  const match = (mode === "companion" ? companionMarkerPattern : narrativeMarkerPattern).exec(text);
  return match ? match.index : -1;
}

export function eventStream(
  emit: (event: PublicAgentEvent) => void,
  provider: string,
  model: string,
  mapUpdate: (notification: any) => Array<any>,
  onDetail?: (detail: AgentDetail) => void,
  onContextWindow?: (tokens: number) => void,
  options: boolean | AcpEventStreamOptions = {},
) {
  const streamOptions: AcpEventStreamOptions =
    typeof options === "boolean"
      ? { text: true, toolNames: options ? undefined : new Set<string>() }
      : options;
  const emitAllToolCalls = options === true;
  const allowText = streamOptions.text !== false;
  const allowedToolNames = streamOptions.toolNames;
  const preambleMode = allowText ? streamOptions.preambleMode : undefined;
  const onContextTokens = streamOptions.onContextTokens;
  const consumeSessionCost = streamOptions.consumeSessionCost;

  let nextMessageIndex = 0;
  let activeMessageIndex: number | undefined;
  let activeMessage: ReturnType<typeof assistantMessage> | undefined;
  let pendingUsage: AssistantUsage | undefined;
  let turnCostUsd = 0;
  let nextContentIndex = 0;
  let textContentIndex: number | undefined;
  let textStarted = false;
  let currentText = "";
  let contentParts: Array<{ index: number; part: any }> = [];
  let activeSourceMessageId: string | undefined;
  let protocolUnlocked = !preambleMode;
  let pendingPreamble = "";

  const emittedTexts: string[] = [];
  const toolCalls: Array<{ type: "toolCall"; id: string; name: string; arguments: any }> = [];

  let thinkingSequence = 0;
  let activeThinkingId: string | undefined;
  let activeThinkingText = "";
  const toolDetails = new Map<string, AgentDetail>();
  let sawAcpToolUpdate = false;

  const finishThinking = (status: "complete" | "failed" = "complete") => {
    if (!activeThinkingId) return;
    if (activeThinkingText.trim()) {
      onDetail?.({
        id: activeThinkingId,
        kind: "thinking",
        text: activeThinkingText,
        status,
      });
    }
    activeThinkingId = undefined;
    activeThinkingText = "";
  };

  const emitThinkingNote = (note: string, status: "complete" | "failed" = "complete") => {
    const trimmed = note.trim();
    if (!trimmed) return;
    finishThinking("complete");
    const id = `thinking:${thinkingSequence++}`;
    onDetail?.({
      id,
      kind: "thinking",
      text: trimmed,
      status,
    });
  };

  const startMessage = () => {
    if (activeMessageIndex !== undefined) return;
    activeMessageIndex = nextMessageIndex++;
    activeMessage = assistantMessage(provider, model);
    nextContentIndex = 0;
    textContentIndex = undefined;
    textStarted = false;
    currentText = "";
    contentParts = [];
    emit({ type: "message_start", messageIndex: activeMessageIndex, message: activeMessage });
  };

  const emitTextDelta = (delta: string) => {
    if (!delta) return;
    startMessage();
    if (!textStarted) {
      textStarted = true;
      textContentIndex = nextContentIndex++;
      contentParts.push({ index: textContentIndex, part: { type: "text", text: "" } });
      emit({
        type: "text_start",
        messageIndex: activeMessageIndex!,
        contentIndex: textContentIndex,
      });
    }
    currentText += delta;
    emit({
      type: "text_delta",
      messageIndex: activeMessageIndex!,
      contentIndex: textContentIndex!,
      delta,
    });
  };

  const applyPendingUsage = () => {
    if (!pendingUsage || activeMessageIndex === undefined || !activeMessage) return;
    activeMessage = {
      ...activeMessage,
      usage: mergeUsage(activeMessage.usage, pendingUsage),
    };
    pendingUsage = undefined;
    emit({
      type: "usage",
      messageIndex: activeMessageIndex,
      usage: structuredClone(activeMessage.usage),
    });
  };

  const recordUsage = (usage: AssistantUsage) => {
    pendingUsage = pendingUsage ? mergeUsage(pendingUsage, usage) : structuredClone(usage);
    applyPendingUsage();
  };

  const closeActiveMessage = (stopReason: "stop" | "length" | "aborted" | "error" = "stop") => {
    if (activeMessageIndex === undefined || !activeMessage) return;
    applyPendingUsage();
    if (textStarted) {
      emit({
        type: "text_end",
        messageIndex: activeMessageIndex,
        contentIndex: textContentIndex!,
        content: currentText,
      });
      if (currentText.trim()) emittedTexts.push(currentText);
    }
    emit({
      type: "message_end",
      messageIndex: activeMessageIndex,
      message: {
        ...activeMessage,
        stopReason,
        content: contentParts
          .map(({ index, part }) => ({
            index,
            part: part.type === "text" ? { type: "text", text: currentText } : part,
          }))
          .sort((left, right) => left.index - right.index)
          .map(({ part }) => part),
      },
    });
    activeMessageIndex = undefined;
    activeMessage = undefined;
    nextContentIndex = 0;
    textContentIndex = undefined;
    textStarted = false;
    currentText = "";
    contentParts = [];
  };

  const flushPreambleToThinking = (status: "complete" | "failed" = "complete") => {
    if (!pendingPreamble) return;
    const preamble = pendingPreamble;
    pendingPreamble = "";
    emitThinkingNote(preamble, status);
  };

  const onToolBoundary = () => {
    finishThinking("complete");
    flushPreambleToThinking("complete");
    if (allowText && textStarted) closeActiveMessage("stop");
    activeSourceMessageId = undefined;
    if (preambleMode) protocolUnlocked = false;
  };

  const recordToolDetail = (activity: {
    toolCallId: string;
    title?: string;
    status?: AgentDetail["status"];
    arguments?: string;
    result?: string;
    error?: string;
  }) => {
    const id = `tool:${activity.toolCallId}`;
    const existing = toolDetails.get(id);
    const next: AgentDetail = {
      id,
      kind: "tool",
      text: activity.title ?? existing?.text ?? activity.toolCallId,
      status: activity.status ?? existing?.status ?? "running",
      ...(activity.arguments !== undefined || existing?.arguments !== undefined
        ? { arguments: activity.arguments ?? existing?.arguments }
        : {}),
      ...(activity.result !== undefined || existing?.result !== undefined
        ? { result: activity.result ?? existing?.result }
        : {}),
      ...(activity.error !== undefined || existing?.error !== undefined
        ? { error: activity.error ?? existing?.error }
        : {}),
    };
    toolDetails.set(id, next);
    onDetail?.(next);
  };

  return {
    accept(notification: any) {
      for (const activity of mapUpdate(notification)) {
        if (activity.type === "text") {
          finishThinking("complete");
          if (!allowText) continue;
          const incomingId =
            typeof activity.messageId === "string" && activity.messageId
              ? activity.messageId
              : undefined;
          if (incomingId && activeSourceMessageId && incomingId !== activeSourceMessageId) {
            if (textStarted) closeActiveMessage("stop");
            if (preambleMode && !protocolUnlocked && pendingPreamble) {
              if (!pendingPreamble.endsWith("\n")) pendingPreamble += "\n";
            }
          }
          if (incomingId) activeSourceMessageId = incomingId;
          if (!preambleMode || protocolUnlocked) {
            emitTextDelta(activity.delta);
          } else {
            pendingPreamble += activity.delta;
            const markerIndex = findProtocolMarkerStart(pendingPreamble, preambleMode);
            if (markerIndex >= 0) {
              const preamble = pendingPreamble.slice(0, markerIndex);
              const payload = pendingPreamble.slice(markerIndex);
              pendingPreamble = "";
              if (preamble.trim()) emitThinkingNote(preamble, "complete");
              protocolUnlocked = true;
              emitTextDelta(payload);
            }
          }
        } else if (activity.type === "thought") {
          if (!activeThinkingId) {
            activeThinkingId = `thinking:${thinkingSequence++}`;
            activeThinkingText = "";
          }
          activeThinkingText += activity.delta;
          if (activeThinkingText.trim()) {
            onDetail?.({
              id: activeThinkingId,
              kind: "thinking",
              text: activeThinkingText,
              status: "running",
            });
          }
        } else if (activity.type === "tool" || activity.type === "tool_update") {
          sawAcpToolUpdate = true;
          const toolCallId = activity.toolCallId ?? `acp-${toolDetails.size}`;
          if (activity.type === "tool" || !toolDetails.has(`tool:${toolCallId}`)) onToolBoundary();
          recordToolDetail({
            toolCallId,
            title: activity.title ?? activity.compactText?.trim(),
            status: activity.status,
            arguments: activity.arguments,
            result: activity.result ?? (activity.compactText ? activity.text?.trim() : undefined),
            error: activity.error,
          });
        } else if (activity.type === "usage") {
          if (typeof activity.size === "number" && activity.size > 0)
            onContextWindow?.(activity.size);
          if (typeof activity.used === "number" && activity.used >= 0)
            onContextTokens?.(activity.used);
          if (typeof activity.costAmount === "number" && activity.costAmount >= 0) {
            const delta = consumeSessionCost
              ? consumeSessionCost(activity.costAmount)
              : activity.costAmount;
            if (delta > 0) turnCostUsd += delta;
          }
        }
      }
    },
    finish(stopReason: "stop" | "length" | "aborted" | "error") {
      const detailStatus =
        stopReason === "error" || stopReason === "aborted" ? "failed" : "complete";
      finishThinking(detailStatus);
      for (const detail of toolDetails.values()) {
        if (detail.status === "running") {
          const settled: AgentDetail = { ...detail, status: detailStatus };
          toolDetails.set(detail.id, settled);
          onDetail?.(settled);
        }
      }
      if (pendingPreamble) {
        if (
          allowText &&
          preambleMode !== "companion" &&
          (stopReason === "stop" || stopReason === "length")
        ) {
          const fallback = pendingPreamble;
          pendingPreamble = "";
          if (fallback.trim()) emitTextDelta(fallback);
        } else {
          flushPreambleToThinking(detailStatus);
        }
      }
      if (turnCostUsd > 0) {
        const costUsage = normalizeAcpUsage(undefined, turnCostUsd);
        turnCostUsd = 0;
        if (costUsage)
          pendingUsage = pendingUsage ? mergeUsage(pendingUsage, costUsage) : costUsage;
      }
      if (activeMessageIndex === undefined && (nextMessageIndex === 0 || pendingUsage))
        startMessage();
      closeActiveMessage(stopReason);
      return { text: emittedTexts.join("\n\n"), toolCalls };
    },
    nextTurn() {
      onToolBoundary();
    },
    collectedText() {
      return [...emittedTexts, ...(currentText.trim() ? [currentText] : [])].join("\n\n");
    },
    recordUsage,
    usage(tokens: number) {
      const normalized = normalizeAcpUsage({ inputTokens: tokens, totalTokens: tokens });
      if (normalized) recordUsage(normalized);
    },
    toolCall(invocation: { id: string; name: string; arguments: Record<string, unknown> }) {
      const shouldEmit = emitAllToolCalls || Boolean(allowedToolNames?.has(invocation.name));
      if (!shouldEmit) {
        onToolBoundary();
        if (!sawAcpToolUpdate) {
          recordToolDetail({
            toolCallId: `mcp:${invocation.id}`,
            title: invocation.name,
            status: "running",
            arguments: formatAcpDetailValue(invocation.arguments),
          });
        }
        return;
      }
      startMessage();
      const index = nextContentIndex++;
      const toolCall = {
        type: "toolCall" as const,
        id: invocation.id,
        name: invocation.name,
        arguments: invocation.arguments as any,
      };
      toolCalls.push(toolCall);
      contentParts.push({ index, part: toolCall });
      emit({
        type: "toolcall_start",
        messageIndex: activeMessageIndex!,
        contentIndex: index,
        toolCall,
      });
      emit({
        type: "toolcall_end",
        messageIndex: activeMessageIndex!,
        contentIndex: index,
        toolCall,
      });
    },
    toolResult(invocationId: string, result: { isError?: boolean; content?: unknown }) {
      const id = `tool:mcp:${invocationId}`;
      if (!toolDetails.has(id)) return;
      const text = Array.isArray(result.content)
        ? result.content
            .flatMap((part: any) =>
              part?.type === "text" && typeof part.text === "string" && part.text.trim()
                ? [part.text.trim()]
                : [],
            )
            .join("\n") || undefined
        : formatAcpDetailValue(result);
      recordToolDetail({
        toolCallId: `mcp:${invocationId}`,
        status: result.isError ? "failed" : "complete",
        ...(result.isError ? { error: text } : { result: text }),
      });
    },
  };
}

export function promptText(
  system: string,
  append: string[],
  text: string,
  replay: string[],
): string {
  const replayText = replay.length ? `\n\n## 已有对话记录\n${replay.join("\n\n")}` : "";
  return `${system}\n\n${append.join("\n\n")}${replayText}\n\n## 当前输入\n${text}`;
}

function createCompanionTools(
  args: any,
  signal: AbortSignal,
  onWithdrawn: () => void,
): ToolDefinition[] {
  let withdrawn = false;
  const tools: any[] = [
    {
      name: "companion_withdraw_action",
      description:
        "放弃自己的一条待提交行动，将原消息改为聊天并保留正文，不再交主持裁定。messageId 使用本轮 pendingAction.id，不猜 ID；只能撤回自己的行动，已开始提交给主持的行动不能撤回。普通聊天或沉默不会撤回行动。可以先聊天说明改主意，再调用本工具；成功后结束本轮，不再提交新行动。",
      parameters: Type.Object({ messageId: Type.String() }),
      execute: async (_id: string, params: unknown) => {
        signal.throwIfAborted();
        if (withdrawn) throw new Error("本轮已撤回行动，请结束回复");
        if (!args.withdrawAction) throw new Error("本轮没有撤回行动的能力");
        const input = companionWithdrawalSchema.parse(params);
        const message = await args.withdrawAction(input.messageId);
        withdrawn = true;
        onWithdrawn();
        return {
          content: [{ type: "text", text: "该行动已改为聊天，不再提交主持。请结束本轮。" }],
          details: { messageId: message.id },
        };
      },
    },
  ];
  if (args.companion.documentAccess)
    tools.push(...createCompanionDocumentTools(args.roomDirectory, signal));
  return tools;
}

export interface AcpRuntimeOptions {
  readonly providerId: string;
  readonly agent: AcpAgentCommand;
}

const ACP_IDLE_CLOSE_MS = 10 * 60_000;

export function createAcpRuntime(options: AcpRuntimeOptions): Runtime {
  const sessions = new Map<
    string,
    {
      connection: AcpClientConnection;
      sessionId: string;
      cwd: string;
      savedPath: string;
      bridge: AcpMcpBridge;
      mcpServer: any;
      configOptions?: any[];
      contextWindow?: number;
      reportedCostUsd: number;
      activeRuns: number;
      idleTimer?: ReturnType<typeof setTimeout>;
      bridgeState: {
        tools: ToolDefinition[];
        rollDice?: NonNullable<Parameters<Runtime["run"]>[0]["rollDice"]>;
        stream?: ReturnType<typeof eventStream>;
        onToolExecuted?: () => void;
      };
    }
  >();
  const closeSession = async (key: string) => {
    const session = sessions.get(key);
    if (!session) return;
    if (session.idleTimer) clearTimeout(session.idleTimer);
    sessions.delete(key);
    await session.connection.close().catch(() => undefined);
    await session.bridge.close().catch(() => undefined);
  };
  const scheduleSessionIdleClose = (key: string) => {
    const session = sessions.get(key);
    if (!session || session.activeRuns > 0) return;
    if (session.idleTimer) clearTimeout(session.idleTimer);
    session.idleTimer = setTimeout(() => {
      const current = sessions.get(key);
      if (!current || current !== session || current.activeRuns > 0) return;
      void closeSession(key);
    }, ACP_IDLE_CLOSE_MS);
    session.idleTimer.unref?.();
  };
  return {
    async closeRoom(roomDirectory) {
      const prefix = `${roomDirectory}:`;
      for (const key of [...sessions.keys()]) {
        if (!key.startsWith(prefix)) continue;
        await closeSession(key);
      }
    },
    async run(args) {
      if (args.config.provider !== options.providerId)
        throw new Error(`ACP runtime provider 不匹配：${args.config.provider}`);
      if (args.operation === "compact")
        throw new Error("ACP 后端由外部 CLI 自动管理上下文，不支持手动压缩");
      const room = args.roomDirectory;
      const cwd = join(room, "game");
      const actorId = args.companion?.id ?? "host";
      if (actorId !== "host" && !identityIdSchema.safeParse(actorId).success)
        throw new Error("队友会话标识无效");
      const sessionKey = `${room}:${actorId}:${args.hostChat ? "chat" : "game"}`;
      const savedFile =
        actorId === "host" && args.hostChat ? "acp-host-chat.json" : `acp-${actorId}.json`;
      const savedPath = join(room, "agent", savedFile);
      await mkdir(dirname(savedPath), { recursive: true, mode: 0o700 });
      const folderIndex = args.companion ? "" : await readFolderIndex(room, cwd);
      const currentFolderIndexHash = folderIndex ? hashFolderIndex(folderIndex) : undefined;
      const resources = roomResources(
        cwd,
        folderIndex,
        args.companion ? "" : await readHostPrompt(join(room, "module")),
        args.companion ? undefined : readRoomSettings(room).hostSystemPrompt,
        args.companion ? "companion" : "host",
        undefined,
        [],
        await readOpeningBackground(room),
        Boolean(args.hostChat),
      );
      const system = args.companion
        ? companionInstructions(
            args.companion.personality,
            args.companion.initiative,
            args.companion.documentAccess,
            readRoomSettings(room).companionRoleplayPrompt,
          )
        : `${resources.getSystemPrompt()}\n\n${resources.getAppendSystemPrompt().join("\n\n")}`;
      let companionActionWithdrawn = false;
      const tools = args.companion
        ? createCompanionTools(args, args.signal, () => {
            companionActionWithdrawn = true;
          })
        : args.hostChat
          ? (await createGameTools(room, args.signal)).filter((tool) =>
              ["read", "find", "grep", "ls"].includes(tool.name),
            )
          : await createGameTools(room, args.signal);
      if (!args.companion && !args.hostChat) {
        tools.push({
          name: "roll_dice",
          label: "掷骰",
          executionMode: "sequential",
          description: "发起公开掷骰并返回真实结果。",
          parameters: Type.Object({
            expression: Type.String(),
            reason: Type.Optional(Type.String()),
            targetPlayerId: Type.Optional(Type.String()),
          }),
          execute: async (_id: string, parameters: unknown) => {
            const roll = bridgeState.rollDice;
            if (!roll) throw new Error("当前阶段不允许掷骰");
            const result = await roll(diceOptionsSchema.parse(parameters));
            return {
              content: [{ type: "text" as const, text: JSON.stringify(result) }],
              details: {},
            };
          },
        } as any);
      }
      const subscriptions = new ContextSubscriptions(room, args.signal, args.companion?.id);
      if (subscriptions.enabled() && !args.hostChat) tools.push(subscriptions.tool());
      const existing = sessions.get(sessionKey);
      if (existing?.idleTimer) {
        clearTimeout(existing.idleTimer);
        existing.idleTimer = undefined;
      }
      const bridgeState = existing?.bridgeState ?? {
        tools: tools as ToolDefinition[],
        rollDice: undefined,
        stream: undefined,
        onToolExecuted: undefined as (() => void) | undefined,
      };
      bridgeState.tools = tools;
      bridgeState.rollDice = args.rollDice;
      let bridge = existing?.bridge;
      let mcpServer = existing?.mcpServer;
      let saved = await readSaved(savedPath);
      const previousPrompts = saved?.cwd === cwd ? saved.prompts : [];
      const matchingSaved =
        saved?.cwd === cwd &&
        saved.provider === args.config.provider &&
        saved.model === args.config.model;
      let createdBridge: AcpMcpBridge | undefined;
      let createdConnection: AcpClientConnection | undefined;
      try {
        if (!bridge || !matchingSaved) {
          if (bridge) await bridge.close().catch(() => undefined);
          bridge = new AcpMcpBridge({
            tools: () => bridgeState.tools,
            onCall: async (invocation: any) => {
              bridgeState.onToolExecuted?.();
              bridgeState.stream?.toolCall(invocation);
              const tool = bridgeState.tools.find((item) => item.name === invocation.name);
              if (!tool) {
                const missing = { content: [{ type: "text", text: "工具不存在" }], isError: true };
                bridgeState.stream?.toolResult(invocation.id, missing);
                return missing;
              }
              try {
                const result = await (tool as any).execute(invocation.id, invocation.arguments);
                bridgeState.stream?.toolResult(invocation.id, result ?? {});
                return result;
              } catch (error) {
                const failed = {
                  content: [
                    { type: "text", text: error instanceof Error ? error.message : String(error) },
                  ],
                  isError: true,
                };
                bridgeState.stream?.toolResult(invocation.id, failed);
                return failed;
              }
            },
          });
          createdBridge = bridge;
          mcpServer = await bridge.start();
        }
        let connection = existing?.connection;
        let sessionId = existing?.sessionId;
        let createdSession = false;
        if (!connection || connection.closed || !matchingSaved) {
          await existing?.connection.close().catch(() => undefined);
          connection = await createSerializedConnection({ ...options.agent, cwd });
          createdConnection = connection;
          const initialize = await connection.initialize(args.signal);
          sessionId = undefined;
          let sessionInfo: any;
          if (matchingSaved && saved) {
            try {
              if (initialize.agentCapabilities?.sessionCapabilities?.resume) {
                sessionInfo = await connection.resumeSession(
                  saved.sessionId,
                  cwd,
                  args.signal,
                  mcpServer ? [mcpServer] : [],
                );
                sessionId = saved.sessionId;
              } else if (initialize.agentCapabilities?.loadSession === true) {
                sessionInfo = await connection.loadSession(
                  saved.sessionId,
                  cwd,
                  args.signal,
                  mcpServer ? [mcpServer] : [],
                );
                sessionId = saved.sessionId;
              }
            } catch {
              sessionId = undefined;
            }
          }
          if (!sessionId) {
            const created = await connection.newSession(
              cwd,
              args.signal,
              mcpServer ? [mcpServer] : [],
            );
            sessionInfo = created;
            const createdSessionId = String(created.sessionId);
            sessionId = createdSessionId;
            createdSession = true;
            saved = {
              sessionId: createdSessionId,
              cwd,
              provider: args.config.provider,
              model: args.config.model,
              prompts: previousPrompts,
            };
          }
          if (!sessionId) throw new Error("ACP session 未创建");
          await selectAcpModel(
            connection,
            sessionId,
            sessionInfo,
            args.config.model,
            args.config.thinkingLevel,
            args.config.fast,
            args.signal,
          );
          const contextWindow = resolveAcpModelContextWindow(
            initialize,
            sessionInfo,
            args.config.model,
          );
          sessions.set(sessionKey, {
            connection,
            sessionId,
            cwd,
            savedPath,
            bridge,
            mcpServer,
            configOptions: sessionInfo?.configOptions,
            contextWindow,
            reportedCostUsd: 0,
            activeRuns: 0,
            bridgeState,
          });
          createdBridge = undefined;
          createdConnection = undefined;
        } else {
          // 复用会话时同步思考强度与快速模式，无需重建 session。
          await selectAcpModel(
            connection,
            sessionId!,
            { configOptions: existing?.configOptions },
            args.config.model,
            args.config.thinkingLevel,
            args.config.fast,
            args.signal,
          );
        }
        const activeSession = sessions.get(sessionKey);
        if (!sessionId || !activeSession) throw new Error("ACP session 未创建");
        activeSession.activeRuns++;
        const activeSessionId = sessionId;
        if (activeSession.contextWindow && activeSession.contextWindow > 0)
          args.onContextWindow?.(activeSession.contextWindow);
        let emitted = false;
        let acceptUpdates = true;
        const stream = eventStream(
          args.onAgentEvent,
          args.config.provider,
          args.config.model,
          (notification) => {
            const activities = mapSessionUpdate(notification);
            if (activities.length) emitted = true;
            return activities;
          },
          args.onDetail,
          (size) => {
            activeSession.contextWindow = size;
            args.onContextWindow?.(size);
          },
          {
            text: true,
            preambleMode: args.companion ? "companion" : "narrative",
            onContextTokens: args.onContextTokens,
            consumeSessionCost: (cumulativeUsd) => {
              const delta = Math.max(0, cumulativeUsd - activeSession.reportedCostUsd);
              if (cumulativeUsd > activeSession.reportedCostUsd)
                activeSession.reportedCostUsd = cumulativeUsd;
              return delta;
            },
          },
        );
        bridgeState.stream = stream;
        bridgeState.onToolExecuted = () => {
          emitted = true;
        };
        connection.setHandlers({
          onUpdate: (notification: any) => {
            if (acceptUpdates && notification.sessionId === activeSessionId)
              stream.accept(notification);
          },
          onPermission: async (request: any) => {
            args.onDetail?.({
              id: `permission:${Date.now()}:${Math.random()}`,
              kind: "tool",
              text: `ACP 权限请求已拒绝：${request.toolCall?.title ?? request.title ?? "未命名操作"}`,
              error: "TARP 当前没有权限确认界面，默认安全策略拒绝该请求。",
              status: "failed",
            });
            return { outcome: { outcome: "cancelled" } };
          },
        });
        const current = saved ?? {
          sessionId: activeSessionId,
          cwd,
          provider: args.config.provider,
          model: args.config.model,
          prompts: [],
        };
        const receivedReceipts =
          args.companion && !createdSession
            ? new Map<string, string>(current.companionEventReceipts ?? [])
            : new Map<string, string>();
        const companionFiltered = args.companion
          ? filterCompanionInput(args.text, receivedReceipts)
          : undefined;
        const inputText = companionFiltered?.text ?? args.text;
        const subscriptionText = await subscriptions.prompt();
        const folderIndexChanged =
          !args.companion &&
          !createdSession &&
          Boolean(currentFolderIndexHash && current.folderIndexHash !== currentFolderIndexHash);
        const extras = [
          ...(folderIndexChanged ? [folderIndex] : []),
          ...(subscriptionText ? [subscriptionText] : []),
        ];
        const prompt = createdSession
          ? promptText(system, extras, inputText, current.prompts)
          : `${extras.length ? `${extras.join("\n\n")}\n\n` : ""}## 当前输入\n${inputText}`;
        try {
          if (args.inputBatch && args.onInputReceived) {
            args.onInputReceived({
              batchId: args.inputBatch.id,
              messageId: args.messageId,
              reference: {
                sessionId: `acp:${activeSessionId}`,
                beforeEntryId: null,
                afterEntryId: null,
              },
            } as any);
          }
          let response;
          for (let attempt = 0; ; attempt++) {
            try {
              response = await connection.prompt(activeSessionId, prompt, args.signal);
              break;
            } catch (error) {
              const retryDelay = ACP_RETRY_DELAYS_MS[attempt];
              if (
                retryDelay === undefined ||
                !shouldRetryAcpPrompt(error, {
                  aborted: args.signal.aborted,
                  connectionClosed: connection.closed,
                  emitted,
                })
              )
                throw error;
              await waitForAcpRetry(retryDelay, args.signal);
            }
          }
          const initialMetrics = extractAcpPromptMetrics(response);
          if (initialMetrics.contextTokens !== undefined)
            args.onContextTokens?.(initialMetrics.contextTokens);
          if (initialMetrics.usage) stream.recordUsage(initialMetrics.usage);
          if (args.signal.aborted) {
            stream.finish("aborted");
            return;
          }
          if (args.companion) {
            const checkDecision = () => {
              const parsed = parseCompanionOutput(stream.collectedText());
              const responded = companionActionWithdrawn || parsed.segments.length > 0;
              const silent = !responded && parsed.silent;
              return { responded, silent };
            };
            let decision = checkDecision();
            if (!decision.responded && (args.requireResponse || !decision.silent)) {
              stream.nextTurn();
              response = await connection.prompt(
                activeSessionId,
                args.requireResponse
                  ? "你被明确点名了。请按分段协议输出 <message chat> 或 <message action> 回应刚才 trigger 中的消息，或在确需撤回自己待提交行动时调用 companion_withdraw_action；不要保持沉默。"
                  : "本轮尚未收到有效决定。需要发言或行动时按分段协议输出 <message chat> 或 <message action>；需要撤回自己待提交的行动时调用 companion_withdraw_action；没有新的贡献时输出 <message silent>，无需说明原因。",
                args.signal,
              );
              const retryMetrics = extractAcpPromptMetrics(response);
              if (retryMetrics.contextTokens !== undefined)
                args.onContextTokens?.(retryMetrics.contextTokens);
              if (retryMetrics.usage) stream.recordUsage(retryMetrics.usage);
              if (args.signal.aborted) {
                stream.finish("aborted");
                return;
              }
              decision = checkDecision();
              if (args.requireResponse && !decision.responded) {
                stream.finish("stop");
                throw new NoCompanionResponseError();
              }
            }
          }
          const result = stream.finish(response.stopReason === "max_tokens" ? "length" : "stop");
          const assistant =
            result.text ||
            (result.toolCalls.length ? `工具调用：${JSON.stringify(result.toolCalls)}` : "");
          current.prompts = [
            ...current.prompts,
            `用户：${args.text}`,
            ...(assistant ? [`助手：${assistant}`] : []),
          ].slice(-20);
          if (companionFiltered) {
            for (const [id, fingerprint] of companionFiltered.changes)
              receivedReceipts.set(id, fingerprint);
            current.companionEventReceipts = [...receivedReceipts.entries()];
          } else if (currentFolderIndexHash) {
            current.folderIndexHash = currentFolderIndexHash;
          } else {
            delete current.folderIndexHash;
          }
          await saveJson(savedPath, current);
        } catch (error) {
          acceptUpdates = false;
          stream.finish(args.signal.aborted ? "aborted" : "error");
          throw error;
        } finally {
          acceptUpdates = false;
          bridgeState.stream = undefined;
          bridgeState.rollDice = undefined;
          bridgeState.onToolExecuted = undefined;
          bridgeState.tools = [];
          connection.setHandlers({});
          activeSession.activeRuns = Math.max(0, activeSession.activeRuns - 1);
          scheduleSessionIdleClose(sessionKey);
        }
      } catch (error) {
        if (createdConnection) await createdConnection.close().catch(() => undefined);
        if (createdBridge) await createdBridge.close().catch(() => undefined);
        throw error;
      }
    },
  };
}
