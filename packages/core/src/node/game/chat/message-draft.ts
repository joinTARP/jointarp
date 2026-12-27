import { documentIdentity, documentTypeId } from "@jointarp/module/document-path";

import type { AgentRun } from "../../../shared/game";
import { resolveMentionRefs, type MentionTarget } from "../../../shared/mentions";
import type { MessageDraft, PublicMessageAuthor } from "../../../shared/public-message";

export function messageOperationId(runId: string, toolCallId: string) {
  return `${runId}:${toolCallId}`;
}

/** 流式参数可能尚未传完，NPC 身份未确认时先显示主持。正式提交必须通过全部校验。 */
export function resolveMessageDraft(
  run: AgentRun,
  targets: readonly MentionTarget[],
  args: { speaker?: unknown; intent?: unknown; mentions?: unknown },
  mode: "preview" | "submit",
) {
  const mentions = resolveMentionRefs(args.mentions, targets);
  const intent: MessageDraft["intent"] =
    run.companionId && args.intent === "action" && !mentions.length ? "action" : "chat";
  const author: PublicMessageAuthor = run.companionId
    ? { kind: "companion", id: run.companionId, label: run.nickname }
    : { kind: "host", id: "agent", label: run.nickname };
  const draft = { author, intent, mentions };
  const invalid = (reason: string) => {
    if (mode === "submit") throw new Error(reason);
    return draft;
  };

  if (run.companionId) return args.speaker ? invalid("队友不能指定说话人") : draft;
  if (args.intent === "action") return invalid("主持不能提交行动");
  const speaker = args.speaker as Record<string, unknown> | undefined;
  if (speaker?.kind !== "npc") return draft;
  if (!speaker.path || run.chatOnly) return invalid("本轮不能使用此 NPC 身份");
  const path = typeof speaker.path === "string" ? documentIdentity(speaker.path.trim()) : "";
  if (!documentTypeId(path)) return invalid("NPC 文档路径无效");
  if (targets.some((t) => t.path && documentIdentity(t.path) === path))
    return invalid("不能代演玩家角色");
  const label = (typeof speaker.name === "string" && speaker.name.trim()) || "NPC";
  return { ...draft, author: { kind: "npc" as const, id: path, label, path } };
}
