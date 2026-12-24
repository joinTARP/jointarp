import { applyAgentEvent } from "@jointarp/core/shared/agent-message";
import type {
  ChatEvent,
  ChatMessage,
  SubmissionModeSnapshot,
  SteeringSnapshot,
} from "@jointarp/core/shared/game";

import { ChatTimeline, type ChatTimelineEntry } from "./chat-timeline";
import { mergeMessages, type GameClient } from "./game-client";

export interface RoomChatSnapshot {
  messages: ChatMessage[];
  timeline: ChatTimelineEntry[];
  submissionMode: SubmissionModeSnapshot;
  pendingMessageIds: string[];
  hasMore: boolean;
  initialized: boolean;
  steering: SteeringSnapshot;
  isHost: boolean;
}
export function emptyRoomChat(): RoomChatSnapshot {
  return {
    messages: [],
    timeline: [],
    submissionMode: { mode: "auto", revision: 0 },
    pendingMessageIds: [],
    hasMore: false,
    initialized: false,
    steering: { enabled: false, revision: 0, entries: [] },
    isHost: false,
  };
}

/** 消息、提交模式和待提交集合的唯一状态归属，统一合并通知、响应和历史。 */
export class RoomChatStore {
  private state = emptyRoomChat();
  private positions = new Map<string, number>();
  private timeline = new ChatTimeline();

  private reindex(messages: ChatMessage[]) {
    this.positions.clear();
    for (const [index, message] of messages.entries()) this.positions.set(message.id, index);
  }

  private submissionModeKnown = false;
  private listeners = new Set<() => void>();
  private historyRequest?: Promise<ChatMessage[]>;
  // 实时通知可能更新尚未翻到的旧行动，只有历史页能推进分页边界。
  private beforeSequence?: number;
  private historyEpoch = 0;
  private refreshRequest?: Promise<Awaited<ReturnType<GameClient["chat"]["history"]>>>;
  constructor(
    private readonly client: GameClient,
    private readonly roomId: string,
  ) {}
  getSnapshot = () => this.state;
  getMessagesSnapshot = () => this.state.messages;
  getTimelineSnapshot = () => this.state.timeline;
  getPendingIdsSnapshot = () => this.state.pendingMessageIds;
  getInputSnapshot = () =>
    this.state.submissionMode.mode + "|" + this.state.pendingMessageIds.join(",");
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };
  private publish(change: Partial<RoomChatSnapshot>) {
    this.state = { ...this.state, ...change };
    for (const listener of this.listeners) listener();
  }
  initialize(page: Omit<RoomChatSnapshot, "initialized" | "timeline">) {
    this.reindex(page.messages);
    this.beforeSequence = page.messages[0]?.sequence;
    const submissionMode = this.acceptSubmissionMode(page.submissionMode);
    this.publish({
      messages: page.messages,
      timeline: this.timeline.update(page.messages),
      submissionMode,
      pendingMessageIds: page.pendingMessageIds,
      hasMore: page.hasMore,
      initialized: true,
      steering:
        page.steering.revision >= this.state.steering.revision
          ? page.steering
          : this.state.steering,
      isHost: page.isHost,
    });
  }
  reset() {
    this.historyEpoch++;
    this.beforeSequence = undefined;
    this.submissionModeKnown = false;
    this.positions.clear();
    this.timeline = new ChatTimeline();
    this.publish(emptyRoomChat());
  }
  async refresh(signal: AbortSignal) {
    if (this.refreshRequest) return this.refreshRequest;
    const oldestLoaded = this.state.messages[0]?.sequence;
    const epoch = ++this.historyEpoch;
    const request = (async () => {
      const first = await this.client.chat.history({ roomId: this.roomId, limit: 100 }, { signal });
      signal.throwIfAborted();
      let page = first;
      const older: ChatMessage[] = [];
      while (
        oldestLoaded !== undefined &&
        page.hasMore &&
        page.messages[0] &&
        page.messages[0].sequence > oldestLoaded
      ) {
        const beforeSequence = page.messages[0].sequence;
        page = await this.client.chat.history(
          { roomId: this.roomId, limit: 100, beforeSequence },
          { signal },
        );
        signal.throwIfAborted();
        if (page.streamId !== first.streamId)
          throw Object.assign(new Error("聊天通知已更新，请重新同步"), {
            code: "PRECONDITION_FAILED",
            data: { reason: "CHAT_RESYNC_REQUIRED" },
          });
        if (!page.messages.length) break;
        if (page.messages[0].sequence >= beforeSequence)
          throw new Error("聊天历史分页未向前推进，请重新同步");
        older.push(...page.messages);
      }
      if (epoch === this.historyEpoch) {
        const messages = older.length ? mergeMessages(first.messages, older) : first.messages;
        this.initialize({ ...first, messages, hasMore: page.hasMore });
      }
      return first;
    })();
    this.refreshRequest = request;
    try {
      return await request;
    } finally {
      if (this.refreshRequest === request) this.refreshRequest = undefined;
    }
  }
  acceptSteering(snapshot: SteeringSnapshot) {
    if (snapshot.revision > this.state.steering.revision) this.publish({ steering: snapshot });
  }
  confirmSubmissionMode(snapshot: SubmissionModeSnapshot) {
    const submissionMode = this.acceptSubmissionMode(snapshot);
    if (submissionMode !== this.state.submissionMode) this.publish({ submissionMode });
  }
  private acceptSubmissionMode(snapshot: SubmissionModeSnapshot) {
    if (this.submissionModeKnown && snapshot.revision <= this.state.submissionMode.revision)
      return this.state.submissionMode;
    this.submissionModeKnown = true;
    return snapshot;
  }

  private publishMessages(
    messages: ChatMessage[],
    changedIds: readonly string[],
    start: number | undefined,
    hasMore = this.state.hasMore,
  ) {
    const pending = new Set(this.state.pendingMessageIds);
    for (const id of changedIds) {
      const message = messages[this.positions.get(id)!];
      if (message.pendingAgent) pending.add(id);
      else pending.delete(id);
    }
    const previous = this.state.pendingMessageIds;
    const pendingMessageIds =
      pending.size === previous.length && previous.every((id) => pending.has(id))
        ? previous
        : [...pending];
    this.publish({
      messages,
      timeline: this.timeline.update(
        messages,
        start,
        start === undefined ? undefined : this.state.messages[start],
      ),
      pendingMessageIds,
      hasMore,
    });
  }
  acceptMessage(message: ChatMessage) {
    const current = this.state.messages;
    const index = this.positions.get(message.id);
    const previous = index === undefined ? undefined : current[index];
    if (previous && previous.revision >= message.revision) return;

    let messages: ChatMessage[];
    let start: number | undefined = index ?? current.length;
    if (previous && previous.sequence === message.sequence) {
      messages = current.slice();
      messages[start] = message;
    } else if (
      !previous &&
      (!current.length || message.sequence >= current[current.length - 1].sequence)
    ) {
      messages = current.concat(message);
      this.positions.set(message.id, start);
    } else {
      // 迟到的旧行动或次序修订可能改变后续所有位置。
      messages = mergeMessages(current, [message]);
      this.reindex(messages);
      start = undefined;
    }
    this.publishMessages(messages, [message.id], start);
  }
  applyEvent(event: ChatEvent) {
    if (event.type === "steering") {
      this.acceptSteering(event.snapshot);
      return;
    }
    if (event.type === "mode") {
      this.confirmSubmissionMode(event.snapshot);
      return;
    }
    if (event.type === "message") {
      this.acceptMessage(event.message);
      return;
    }
    const index = this.positions.get(event.messageId);
    const previous = index === undefined ? undefined : this.state.messages[index];
    const updated = applyAgentEvent(previous, event);
    if (updated !== previous) this.acceptMessage(updated);
  }
  async loadOlder(signal?: AbortSignal) {
    await this.refreshRequest;
    // 所有面板共享分页边界；等待另一个面板加载时不发出重复请求。
    if (this.historyRequest) return this.historyRequest;
    const beforeSequence = this.beforeSequence;
    if (!this.state.hasMore || beforeSequence === undefined) return [];
    const epoch = this.historyEpoch;
    const request = (async () => {
      const page = await this.client.chat.history(
        { roomId: this.roomId, beforeSequence },
        { signal },
      );
      if (signal?.aborted || epoch !== this.historyEpoch) return [];
      this.beforeSequence = page.messages[0]?.sequence;
      const messages = mergeMessages(this.state.messages, page.messages);
      this.reindex(messages);
      this.publishMessages(
        messages,
        page.messages.map((message) => message.id),
        undefined,
        page.hasMore,
      );
      return page.messages;
    })();
    this.historyRequest = request;
    try {
      return await request;
    } finally {
      if (this.historyRequest === request) this.historyRequest = undefined;
    }
  }
}
