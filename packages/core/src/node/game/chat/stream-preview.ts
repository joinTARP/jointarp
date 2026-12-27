import { randomUUID } from "node:crypto";

import { sameStream } from "../../../shared/agent-message";
import type { AgentRun, PublicAgentEvent, StreamingMessage } from "../../../shared/game";
import type { MentionTarget } from "../../../shared/mentions";
import { messageOperationId, resolveMessageDraft } from "./message-draft";

type SubmitToolCallEvent = Extract<PublicAgentEvent, { toolCall: unknown }>;

function createDraft(publish: (stream: StreamingMessage) => void) {
  let latest: StreamingMessage;
  let last: StreamingMessage | undefined;
  let lastAt = -Infinity;
  let timer: ReturnType<typeof setTimeout> | undefined;

  function cancel() {
    if (timer) clearTimeout(timer);
    timer = undefined;
  }

  function flush() {
    cancel();
    if (last && sameStream(last, latest)) return;
    last = latest;
    lastAt = Date.now();
    publish(latest);
  }

  function push(stream: StreamingMessage, final: boolean) {
    latest = stream;
    // 窗口从上次实际推送起算，后续增量只替换待发内容，不推迟发送。
    const wait = 40 - (Date.now() - lastAt);
    if (final || wait <= 0) flush();
    else timer ??= setTimeout(flush, wait);
  }

  return { id: randomUUID(), createdAt: new Date().toISOString(), push, cancel };
}

/** 每个运行分段独立管理草稿，工具操作 ID 则沿用整次运行的 ID。 */
export class SubmitMessagePreview {
  private readonly drafts = new Map<string, ReturnType<typeof createDraft>>();

  constructor(
    private readonly run: AgentRun,
    private readonly submitted: Set<string>,
    private readonly publish: (stream: StreamingMessage) => void,
    private readonly clearStreams: (draftId?: string) => void,
  ) {}

  handle(raw: SubmitToolCallEvent, targets: readonly MentionTarget[]) {
    const { run } = this;
    const runId = run.runId ?? run.id;
    const operationId = messageOperationId(runId, raw.toolCall.id);
    const args = raw.toolCall.arguments;
    if (this.submitted.has(operationId) || typeof args.text !== "string" || !args.text.length)
      return;
    let draft = this.drafts.get(operationId);
    if (!draft) {
      draft = createDraft(this.publish);
      this.drafts.set(operationId, draft);
    }
    const { author, intent } = resolveMessageDraft(run, targets, args, "preview");
    draft.push(
      {
        id: draft.id,
        roomId: run.roomId,
        runId,
        sourceRunId: run.id,
        author,
        text: args.text,
        intent,
        ...(run.replyToMessageId ? { replyToMessageId: run.replyToMessageId } : {}),
        createdAt: draft.createdAt,
      },
      raw.type === "toolcall_end",
    );
  }

  get(operationId: string): Pick<StreamingMessage, "id" | "createdAt"> | undefined {
    return this.drafts.get(operationId);
  }

  finish(operationId: string, messageId?: string) {
    if (messageId) this.submitted.add(operationId);
    const draft = this.drafts.get(operationId);
    if (!draft) return;
    draft.cancel();
    this.drafts.delete(operationId);
    // 同 ID 的正式消息会原位替换草稿。回滚、拒绝或命中另一条已落盘消息时单独撤销。
    if (draft.id !== messageId) this.clearStreams(draft.id);
  }

  clear() {
    if (!this.drafts.size) return;
    for (const draft of this.drafts.values()) draft.cancel();
    this.drafts.clear();
    this.clearStreams();
  }
}
