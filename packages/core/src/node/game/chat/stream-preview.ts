import { randomUUID } from "node:crypto";

import { documentIdentity, documentTypeId } from "@jointarp/module/document-path";

import type { AgentRun, PublicAgentEvent, StreamingMessage } from "../../../shared/game";
import { resolveMentionRefs, type MentionTarget } from "../../../shared/mentions";
import type { PublicMessageAuthor } from "../../../shared/public-message";

export type SubmitToolCallEvent = Extract<
  PublicAgentEvent,
  { type: "toolcall_start" | "toolcall_delta" | "toolcall_end" }
>;

interface DraftState {
  readonly id: string;
  readonly createdAt: string;
  readonly sourceRunId: string;
  pending?: StreamingMessage;
  timer?: ReturnType<typeof setTimeout>;
  lastAt: number;
  lastSignature?: string;
}

const STREAM_THROTTLE_MS = 40;

/**
 * 追踪单次运行内尚未落盘的 `submit_message` 流式草稿：
 * 预分配稳定消息 UUID 并做 40ms 节流推送，落盘时移交同 ID 实现前端原位无缝切换。
 */
export class SubmitMessagePreview {
  private readonly drafts = new Map<string, DraftState>();

  constructor(
    private readonly options: {
      runId: string;
      companion: boolean;
      hostChat: boolean;
      publish: (stream: StreamingMessage) => void;
      clear: (sourceRunId: string) => void;
      isActive: () => boolean;
    },
  ) {}

  handle(current: AgentRun, targets: readonly MentionTarget[], raw: SubmitToolCallEvent) {
    if (!this.options.isActive()) return;
    const operationId = `${current.id}:${raw.toolCall.id}`;
    let draft = this.drafts.get(operationId);
    if (!draft) {
      draft = {
        id: randomUUID(),
        createdAt: new Date().toISOString(),
        sourceRunId: current.id,
        lastAt: 0,
      };
      this.drafts.set(operationId, draft);
    }
    const args = raw.toolCall.arguments as Record<string, unknown>;
    if (typeof args.text !== "string" || !args.text.length) return;
    const confirmedMentions = resolveMentionRefs(args.mentions, targets);
    const intent =
      this.options.companion && args.intent === "action" && !confirmedMentions.length
        ? "action"
        : "chat";
    draft.pending = {
      id: draft.id,
      roomId: current.roomId,
      runId: this.options.runId,
      sourceRunId: current.id,
      author: this.resolveAuthor(current, targets, args),
      text: args.text,
      intent,
      ...(current.replyToMessageId ? { replyToMessageId: current.replyToMessageId } : {}),
      createdAt: draft.createdAt,
    };
    const elapsed = Date.now() - draft.lastAt;
    if (raw.type === "toolcall_end" || elapsed >= STREAM_THROTTLE_MS) {
      this.flush(operationId);
    } else if (!draft.timer) {
      draft.timer = setTimeout(() => this.flush(operationId), STREAM_THROTTLE_MS - elapsed);
    }
  }

  /** 落盘前取出预分配 ID 与创建时间，并停止该条目的后续节流推送。 */
  claim(operationId: string): { id: string; createdAt?: string } {
    const draft = this.drafts.get(operationId);
    if (!draft) return { id: randomUUID() };
    if (draft.timer) clearTimeout(draft.timer);
    this.drafts.delete(operationId);
    return { id: draft.id, createdAt: draft.createdAt };
  }

  /** 插话切段或运行结束时清理未提交草稿并通知订阅者移除。 */
  clear(sourceRunId: string) {
    for (const [operationId, draft] of this.drafts) {
      if (draft.sourceRunId !== sourceRunId) continue;
      if (draft.timer) clearTimeout(draft.timer);
      this.drafts.delete(operationId);
    }
    this.options.clear(sourceRunId);
  }

  dispose() {
    for (const draft of this.drafts.values()) if (draft.timer) clearTimeout(draft.timer);
    this.drafts.clear();
  }

  private flush(operationId: string) {
    const draft = this.drafts.get(operationId);
    if (!draft) return;
    if (draft.timer) clearTimeout(draft.timer);
    draft.timer = undefined;
    const pending = draft.pending;
    draft.pending = undefined;
    if (!pending || !this.options.isActive()) return;
    const signature = `${pending.author.kind}:${pending.author.id}:${pending.author.label}:${pending.author.path ?? ""}:${pending.intent}:${pending.text}`;
    if (draft.lastSignature === signature) return;
    draft.lastSignature = signature;
    draft.lastAt = Date.now();
    this.options.publish(pending);
  }

  private resolveAuthor(
    current: AgentRun,
    targets: readonly MentionTarget[],
    rawArgs: Record<string, unknown>,
  ): PublicMessageAuthor {
    if (current.companionId)
      return { kind: "companion", id: current.companionId, label: current.nickname };
    if (!this.options.hostChat && rawArgs.speaker && typeof rawArgs.speaker === "object") {
      const speaker = rawArgs.speaker as Record<string, unknown>;
      if (speaker.kind === "npc" && typeof speaker.path === "string" && speaker.path.trim()) {
        const path = documentIdentity(speaker.path.trim());
        const isPlayerCharacter =
          path && targets.some((t) => t.path && documentIdentity(t.path) === path);
        if (path && documentTypeId(path) && !isPlayerCharacter) {
          const label =
            typeof speaker.name === "string" && speaker.name.trim() ? speaker.name.trim() : "NPC";
          return { kind: "npc", id: path, label, path };
        }
      }
    }
    return { kind: "host", id: "agent", label: current.nickname };
  }
}
