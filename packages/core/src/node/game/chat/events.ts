import { randomUUID } from "node:crypto";

import { ORPCError } from "@orpc/server";

import type { ChatEvent, PublicAgentEvent, StreamingMessage } from "../../../shared/game";
import type { SessionDatabase } from "../../storage/session-database";

type WithoutCursor<T> = T extends unknown ? Omit<T, "cursor"> : never;
export type ChatChange = WithoutCursor<ChatEvent>;

export function agentEventsAffectRoomState(events: readonly PublicAgentEvent[]): boolean {
  return events.some(
    (event) =>
      event.type === "usage" ||
      event.type === "toolcall_start" ||
      event.type === "toolcall_end" ||
      event.type === "message_start",
  );
}

/** 当前数据库连接的短期通知与流式草稿状态；完整消息和运行记录仍由 SQLite 保存。 */
export class ChatEvents {
  readonly streamId = randomUUID();
  cursor = 0;
  private bytes = 0;
  private events: { event: ChatEvent; bytes: number }[] = [];
  private listeners = new Set<(runId: string) => void>();
  private streams = new Map<string, StreamingMessage>();

  activeStreams(): StreamingMessage[] {
    return [...this.streams.values()];
  }

  publish(changes: readonly ChatChange[]) {
    for (const change of changes) {
      const serialized = JSON.stringify({ ...change, cursor: ++this.cursor });
      const event: ChatEvent = JSON.parse(serialized);
      const bytes = Buffer.byteLength(serialized);
      this.events.push({ event, bytes });
      this.bytes += bytes;
      while (this.events.length > 1024 || this.bytes > 8 * 1024 * 1024)
        this.bytes -= this.events.shift()!.bytes;
      if (event.type === "stream") {
        this.streams.set(event.stream.id, event.stream);
      } else if (event.type === "stream_end") {
        if (event.streamId) this.streams.delete(event.streamId);
        else {
          for (const [id, stream] of this.streams)
            if (stream.sourceRunId === event.sourceRunId) this.streams.delete(id);
        }
      } else if (event.type === "message") {
        this.streams.delete(event.message.id);
      } else if (event.type === "run" && event.run.status !== "running") {
        for (const [id, stream] of this.streams)
          if (stream.sourceRunId === event.run.id) this.streams.delete(id);
      }
      const runId =
        event.type === "run"
          ? event.run.id
          : event.type === "agent" && agentEventsAffectRoomState(event.events)
            ? event.runId
            : undefined;
      if (runId) for (const listener of this.listeners) listener(runId);
    }
  }

  after(streamId: string, cursor: number, limit: number): ChatEvent[] {
    const oldest = this.events[0]?.event.cursor ?? this.cursor + 1;
    if (streamId !== this.streamId || cursor < oldest - 1 || cursor > this.cursor)
      throw new ORPCError("PRECONDITION_FAILED", {
        message: "聊天通知已过期，请重新读取消息快照",
        data: { reason: "CHAT_RESYNC_REQUIRED" },
      });
    return this.events
      .filter(({ event }) => event.cursor > cursor)
      .slice(0, limit)
      .map(({ event }) => event);
  }

  onRun(listener: (runId: string) => void) {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }
}

const rooms = new WeakMap<SessionDatabase, ChatEvents>();
export function chatEvents(db: SessionDatabase) {
  let events = rooms.get(db);
  if (!events) rooms.set(db, (events = new ChatEvents()));
  return events;
}
