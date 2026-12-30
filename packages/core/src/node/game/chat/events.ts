import { randomUUID } from "node:crypto";

import { ORPCError } from "@orpc/server";

import type { ChatEvent, StreamingMessage } from "../../../shared/game";
import type { SessionDatabase } from "../../storage/session-database";

type WithoutCursor<T> = T extends unknown ? Omit<T, "cursor"> : never;
export type ChatChange = WithoutCursor<ChatEvent>;

/** 当前数据库连接的短期通知与流式草稿状态；完整消息和运行记录仍由 SQLite 保存。 */
export class ChatEvents {
  readonly streamId = randomUUID();
  cursor = 0;
  private bytes = 0;
  /** 最后一条被容量淘汰的游标；被替换的草稿不提高这条补发下限。 */
  private evicted = 0;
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
      // 草稿是全文快照：紧邻的同一草稿只保留最新一条，客户端结果不变，补发窗口不被逐帧挤满。
      // 中间隔着其他事件时保留旧条目，避免改变多份草稿的出现顺序或与清理事件的先后。
      const last = this.events.at(-1);
      if (
        event.type === "stream" &&
        event.stream &&
        last?.event.type === "stream" &&
        last.event.stream?.id === event.stream.id
      )
        this.bytes -= this.events.pop()!.bytes;
      this.events.push({ event, bytes });
      this.bytes += bytes;
      while (this.events.length > 1024 || this.bytes > 8 * 1024 * 1024) {
        const oldest = this.events.shift()!;
        this.bytes -= oldest.bytes;
        this.evicted = oldest.event.cursor;
      }
      if (event.type === "stream") {
        if (event.stream) this.streams.set(event.stream.id, event.stream);
        else this.clearStreams(event.sourceRunId, event.draftId);
      } else if (event.type === "message") {
        this.streams.delete(event.message.id);
      } else if (event.type === "run" && event.run.status !== "running") {
        this.clearStreams(event.run.id);
      }
      if (event.type === "run") for (const listener of this.listeners) listener(event.run.id);
    }
  }

  private clearStreams(sourceRunId: string, draftId?: string) {
    for (const [id, stream] of this.streams)
      if (stream.sourceRunId === sourceRunId && (!draftId || id === draftId))
        this.streams.delete(id);
  }

  after(streamId: string, cursor: number, limit: number): ChatEvent[] {
    // 游标之后的条目只缺少被替换的旧草稿时仍可补发；只有真正淘汰过的事件才要求重读快照。
    if (streamId !== this.streamId || cursor < this.evicted || cursor > this.cursor)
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
