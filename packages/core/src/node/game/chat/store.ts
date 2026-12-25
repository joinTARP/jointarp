import { ORPCError } from "@orpc/server";

import { applyAgentParts } from "../../../shared/agent-message";
import { agentRunSchema, messageSchema } from "../../../shared/game";
import type {
  AgentRun,
  ChatMessage,
  PublicMessage,
  RunEvent,
  StreamingMessage,
  SubmissionModeSnapshot,
} from "../../../shared/game";
import {
  makePublicMessage,
  type MessageDraft,
  type PublicMessageAuthor,
} from "../../../shared/public-message";
import {
  beginAdventureEdit,
  commitAdventureEdit,
  discardAdventureEdit,
} from "../../sessions/adventure-state";
import { chatField } from "../../storage/session-database";
import { agentEventsAffectRoomState, chatEvents, type ChatChange } from "./events";
import type { RoomState } from "./types";

export interface SubmissionRequest {
  playerId: string;
  operation: "send" | "continue" | "retry";
  requestId: string;
  fingerprint: string;
}

/** 聊天消息、运行记录与事务通知的唯一写入入口。 */
export class ChatStore {
  private pending = new WeakMap<RoomState, ChatChange[]>();

  transaction<T>(
    state: RoomState,
    fn: () => T,
    onCommitted?: (result: T) => void,
    options?: { notify?: "change" | "chat" },
  ): T {
    state.db.sqlite.exec("BEGIN IMMEDIATE");
    let result: T;
    const pending: ChatChange[] = [];
    this.pending.set(state, pending);
    try {
      beginAdventureEdit(state.db);
      result = fn();
      state.db.sqlite.exec("COMMIT");
      this.pending.delete(state);
      onCommitted?.(result);
      chatEvents(state.db).publish(pending);
      commitAdventureEdit(state.db);
    } catch (error) {
      this.pending.delete(state);
      discardAdventureEdit(state.db);
      if (state.db.sqlite.inTransaction) state.db.sqlite.exec("ROLLBACK");
      throw error;
    }
    state.events.emit(options?.notify ?? "change");
    return result;
  }

  event(state: RoomState, change: ChatChange) {
    const pending = this.pending.get(state);
    if (!pending) throw new Error("聊天通知必须在写事务中暂存");
    // ChatEvents.publish 提交时会统一序列化快照，此处无需提前做第二遍 JSON 深拷贝。
    pending.push(change);
  }

  /** 设置文件已原子落盘；仅发布配置通知，不开启空的数据库事务。 */
  publishSubmissionMode(state: RoomState, snapshot: SubmissionModeSnapshot) {
    chatEvents(state.db).publish([{ type: "mode", snapshot }]);
    state.events.emit("change");
  }

  /** 发布瞬态流式消息草稿，不落盘且仅唤醒聊天订阅者。 */
  publishStream(state: RoomState, stream: StreamingMessage) {
    chatEvents(state.db).publish([{ type: "stream", stream }]);
    state.events.emit("chat");
  }

  clearStreams(state: RoomState, sourceRunId: string, streamId?: string) {
    chatEvents(state.db).publish([
      { type: "stream_end", sourceRunId, ...(streamId ? { streamId } : {}) },
    ]);
    state.events.emit("chat");
  }

  private submissionTargetId(state: RoomState, request: SubmissionRequest): string | undefined {
    const saved = state.db.get(
      state.db.query
        .selectFrom("chat_requests")
        .selectAll()
        .where("player_id", "=", request.playerId)
        .where("operation", "=", request.operation)
        .where("request_id", "=", request.requestId),
    );
    if (!saved) return;
    if (saved.fingerprint !== request.fingerprint)
      throw new ORPCError("CONFLICT", { message: "重复请求的内容不同" });
    return saved.target_id;
  }

  submissionMessageResult(state: RoomState, request: SubmissionRequest): ChatMessage | undefined {
    const id = this.submissionTargetId(state, request);
    return id ? this.message(state, id) : undefined;
  }

  submissionRunResult(state: RoomState, request: SubmissionRequest): AgentRun | undefined {
    const id = this.submissionTargetId(state, request);
    return id ? this.run(state, id) : undefined;
  }

  saveSubmission(state: RoomState, request: SubmissionRequest, targetId: string) {
    if (!this.pending.has(state)) throw new Error("提交请求必须与记录一起保存");
    state.db.run(
      state.db.query.insertInto("chat_requests").values({
        player_id: request.playerId,
        operation: request.operation,
        request_id: request.requestId,
        fingerprint: request.fingerprint,
        target_id: targetId,
      }),
    );
  }

  messageOperation(state: RoomState, operationId: string, data?: unknown): string | undefined {
    const row = state.db.get(
      state.db.query
        .selectFrom("chat_message_operations")
        .select(["message_id", "data"])
        .where("operation_id", "=", operationId),
    );
    if (row && data && row.data !== JSON.stringify(data))
      throw new Error("同一消息操作的内容不一致");
    return row?.message_id;
  }

  saveMessageOperation(state: RoomState, operationId: string, messageId: string, data: unknown) {
    if (!this.pending.has(state)) throw new Error("消息操作必须在写事务中保存");
    state.db.run(
      state.db.query
        .insertInto("chat_message_operations")
        .values({ operation_id: operationId, message_id: messageId, data: JSON.stringify(data) }),
    );
  }

  latestMessageSequence(state: RoomState): number {
    const row = state.db.get(
      state.db.query
        .selectFrom("chat_messages")
        .select((eb) => eb.fn.coalesce(eb.fn.max<number>("sequence"), eb.val(0)).as("n")),
    );
    return Number(row?.n ?? 0);
  }

  save(state: RoomState, message: PublicMessage): PublicMessage;
  save(state: RoomState, message: ChatMessage): ChatMessage;
  save(state: RoomState, message: ChatMessage): ChatMessage {
    if (!message.sequence) {
      const result = state.db.run(
        state.db.query.insertInto("chat_messages").values({ id: message.id, data: "{}" }),
      );
      message = { ...message, sequence: Number(result.lastInsertRowid) };
    }
    message = { ...message, revision: message.revision + 1 };
    const data = JSON.stringify(message);
    state.db.run(
      state.db.query.updateTable("chat_messages").set({ data }).where("id", "=", message.id),
    );
    this.event(state, { type: "message", message });
    return message;
  }

  saveRun(state: RoomState, run: AgentRun): AgentRun {
    if (run.inputBatch)
      run = {
        ...run,
        inputBatch: { id: run.inputBatch.id, state: run.inputBatch.state },
      };
    if (!run.sequence) {
      const anchorSequence = run.anchorSequence || this.latestMessageSequence(state);
      const result = state.db.run(
        state.db.query.insertInto("chat_runs").values({ id: run.id, data: "{}" }),
      );
      run = { ...run, sequence: Number(result.lastInsertRowid), anchorSequence };
    }
    run = { ...run, revision: run.revision + 1 };
    const data = JSON.stringify(run);
    state.db.run(state.db.query.updateTable("chat_runs").set({ data }).where("id", "=", run.id));
    this.event(state, { type: "run", run });
    return run;
  }

  submitPublicMessage(
    state: RoomState,
    input: {
      id: string;
      roomId: string;
      author: PublicMessageAuthor;
      draft: MessageDraft;
      createdAt?: string;
      runId?: string;
      sourceRunId?: string;
      replyToMessageId?: string;
      movement?: PublicMessage["movement"];
      pendingAgent?: boolean;
    },
  ): PublicMessage {
    if (!this.pending.has(state)) throw new Error("公开消息必须在写事务中提交");
    const { draft, author, pendingAgent, ...metadata } = input;
    const content = makePublicMessage(author, draft, Boolean(input.movement));
    return this.save(state, {
      ...metadata,
      ...content,
      kind: "message",
      status: "complete",
      sequence: 0,
      revision: 0,
      createdAt: input.createdAt ?? new Date().toISOString(),
      ...(content.intent === "action" && (pendingAgent || author.kind === "companion")
        ? { pendingAgent: true }
        : {}),
    });
  }

  findMessage(state: RoomState, id: string): ChatMessage | undefined {
    const row = state.db.get(
      state.db.query.selectFrom("chat_messages").select("data").where("id", "=", id),
    );
    return row ? messageSchema.parse(JSON.parse(String(row.data))) : undefined;
  }

  message(state: RoomState, id: string): ChatMessage {
    const found = this.findMessage(state, id);
    if (!found) throw new ORPCError("NOT_FOUND", { message: "消息不存在" });
    return found;
  }

  findRun(state: RoomState, id: string): AgentRun | undefined {
    const row = state.db.get(
      state.db.query.selectFrom("chat_runs").select("data").where("id", "=", id),
    );
    return row ? agentRunSchema.parse(JSON.parse(String(row.data))) : undefined;
  }

  run(state: RoomState, id: string): AgentRun {
    const found = this.findRun(state, id);
    if (!found) throw new ORPCError("NOT_FOUND", { message: "运行记录不存在" });
    return found;
  }

  runningDice(state: RoomState) {
    return state.db
      .all(
        state.db.query
          .selectFrom("chat_messages")
          .select("data")
          .where(chatField("kind"), "=", "dice")
          .where(chatField("status"), "=", "running"),
      )
      .map((row) => messageSchema.parse(JSON.parse(String(row.data))));
  }

  runningRuns(state: RoomState): AgentRun[] {
    return state.db
      .all(
        state.db.query
          .selectFrom("chat_runs")
          .select("data")
          .where(chatField("status"), "=", "running")
          .orderBy("sequence", "asc"),
      )
      .map((row) => agentRunSchema.parse(JSON.parse(String(row.data))));
  }

  queuedRuns(state: RoomState): AgentRun[] {
    return state.db
      .all(
        state.db.query
          .selectFrom("chat_runs")
          .select("data")
          .where(chatField("status"), "=", "queued")
          .orderBy("sequence", "asc"),
      )
      .map((row) => agentRunSchema.parse(JSON.parse(String(row.data))));
  }

  firstQueuedRun(state: RoomState): AgentRun | undefined {
    const row = state.db.get(
      state.db.query
        .selectFrom("chat_runs")
        .select("data")
        .where(chatField("status"), "=", "queued")
        .orderBy("sequence", "asc")
        .limit(1),
    );
    return row ? agentRunSchema.parse(JSON.parse(String(row.data))) : undefined;
  }

  appendAgentEvents(state: RoomState, run: AgentRun, events: RunEvent[]): AgentRun {
    const next: AgentRun = {
      ...run,
      revision: run.revision + 1,
      agentMessages: applyAgentParts(run.agentMessages, events),
    };
    const affectsRoomState = agentEventsAffectRoomState(events);
    this.transaction(
      state,
      () => {
        state.db.run(
          state.db.query
            .updateTable("chat_runs")
            .set({ data: JSON.stringify(next) })
            .where("id", "=", next.id),
        );
        this.event(state, {
          type: "agent",
          runId: next.id,
          attemptId: next.attemptId!,
          revision: next.revision,
          events,
        });
      },
      undefined,
      { notify: affectsRoomState ? "change" : "chat" },
    );
    return next;
  }

  history(state: RoomState, beforeSequence: number | undefined, limit: number) {
    const rows = state.db.all(
      state.db.query
        .selectFrom("chat_messages")
        .select("data")
        .where("sequence", "<", beforeSequence ?? Number.MAX_SAFE_INTEGER)
        .orderBy("sequence", "desc")
        .limit(limit + 1),
    );
    const messages = rows
      .slice(0, limit)
      .map((row) => messageSchema.parse(JSON.parse(String(row.data))))
      .reverse();
    const hasMore = rows.length > limit;
    const runs = new Map<string, AgentRun>();
    const addRun = (row: { data: string }) => {
      const parsed = agentRunSchema.parse(JSON.parse(String(row.data)));
      runs.set(parsed.id, parsed);
    };
    // 1. 本页消息引用的运行记录（用于推理与执行细节）。
    const referencedRunIds = [
      ...new Set(
        messages.flatMap((message) => {
          if (message.kind === "message" && message.sourceRunId) return [message.sourceRunId];
          if (message.kind === "dice" && message.dice.sourceRunId)
            return [message.dice.sourceRunId];
          return [];
        }),
      ),
    ];
    if (referencedRunIds.length) {
      for (const row of state.db.all(
        state.db.query.selectFrom("chat_runs").select("data").where("id", "in", referencedRunIds),
      ))
        addRun(row);
    }
    // 2. 落在本页时间线范围内的非隐藏异常终态运行记录（供展示失败提示和重试按钮）。
    const minAnchor = hasMore ? (messages[0]?.sequence ?? 0) : 0;
    const maxAnchor = beforeSequence !== undefined ? beforeSequence - 1 : Number.MAX_SAFE_INTEGER;
    for (const row of state.db.all(
      state.db.query
        .selectFrom("chat_runs")
        .select("data")
        .where(chatField("status"), "in", ["failed", "cancelled", "interrupted"])
        .where(chatField<number>("anchorSequence"), ">=", minAnchor)
        .where(chatField<number>("anchorSequence"), "<=", maxAnchor)
        .orderBy("sequence", "asc"),
    ))
      addRun(row);
    // 3. 首页加载同时返回当前活跃运行与排队记录，以及内存中的流式草稿。
    if (beforeSequence === undefined) {
      for (const row of state.db.all(
        state.db.query
          .selectFrom("chat_runs")
          .select("data")
          .where(chatField("status"), "in", ["running", "queued"])
          .orderBy("sequence", "asc"),
      ))
        addRun(row);
    }
    return {
      messages,
      runs: [...runs.values()].sort((a, b) => a.sequence - b.sequence),
      streams: beforeSequence === undefined ? chatEvents(state.db).activeStreams() : [],
      cursor: chatEvents(state.db).cursor,
      streamId: chatEvents(state.db).streamId,
      hasMore,
    };
  }

  eventsAfter(state: RoomState, streamId: string, cursor: number, limit: number) {
    return chatEvents(state.db).after(streamId, cursor, limit);
  }
}
