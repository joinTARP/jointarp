import { applyRunEvent } from "@jointarp/core/shared/agent-message";
import type {
  AgentRun,
  ChatEvent,
  ChatMessage,
  SteeringSnapshot,
  StreamingMessage,
  SubmissionModeSnapshot,
} from "@jointarp/core/shared/game";

import { ChatTimeline, type ChatTimelineEntry } from "./chat-timeline";
import { mergeMessages, mergeRuns, type GameClient } from "./game-client";

export interface RoomChatSnapshot {
  messages: ChatMessage[];
  runs: AgentRun[];
  streams: StreamingMessage[];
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
    runs: [],
    streams: [],
    timeline: [],
    submissionMode: { mode: "auto", revision: 0 },
    pendingMessageIds: [],
    hasMore: false,
    initialized: false,
    steering: { enabled: false, revision: 0, entries: [] },
    isHost: false,
  };
}

function sameStream(a: StreamingMessage, b: StreamingMessage): boolean {
  return (
    a.id === b.id &&
    a.roomId === b.roomId &&
    a.runId === b.runId &&
    a.sourceRunId === b.sourceRunId &&
    a.text === b.text &&
    a.intent === b.intent &&
    a.replyToMessageId === b.replyToMessageId &&
    a.createdAt === b.createdAt &&
    a.author.kind === b.author.kind &&
    a.author.id === b.author.id &&
    a.author.label === b.author.label &&
    a.author.path === b.author.path
  );
}

/** 消息、运行记录、流式草稿、提交模式和待提交集合的唯一状态归属，统一合并通知、响应和历史。 */
export class RoomChatStore {
  private state = emptyRoomChat();
  private positions = new Map<string, number>();
  private runPositions = new Map<string, number>();
  private timeline = new ChatTimeline();

  private reindexMessages(messages: ChatMessage[]) {
    this.positions.clear();
    for (const [index, message] of messages.entries()) this.positions.set(message.id, index);
  }

  private reindexRuns(runs: AgentRun[]) {
    this.runPositions.clear();
    for (const [index, run] of runs.entries()) this.runPositions.set(run.id, index);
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
  getRunsSnapshot = () => this.state.runs;
  getStreamsSnapshot = () => this.state.streams;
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
    this.reindexMessages(page.messages);
    this.reindexRuns(page.runs);
    const streams = page.streams.filter((stream) => !this.positions.has(stream.id));
    this.beforeSequence = page.messages[0]?.sequence;
    const submissionMode = this.acceptSubmissionMode(page.submissionMode);
    this.publish({
      messages: page.messages,
      runs: page.runs,
      streams,
      timeline: this.timeline.update(page.messages, page.runs, streams),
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
    this.runPositions.clear();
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
      const olderRuns: AgentRun[] = [];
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
        olderRuns.push(...page.runs);
      }
      if (epoch === this.historyEpoch) {
        const messages = older.length ? mergeMessages(first.messages, older) : first.messages;
        const runs = olderRuns.length ? mergeRuns(first.runs, olderRuns) : first.runs;
        this.initialize({ ...first, messages, runs, hasMore: page.hasMore });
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

  private nextPendingMessageIds(messages: ChatMessage[], changedIds: readonly string[]) {
    const pending = new Set(this.state.pendingMessageIds);
    for (const id of changedIds) {
      const message = messages[this.positions.get(id)!];
      if (message.kind === "message" && message.pendingAgent) pending.add(id);
      else pending.delete(id);
    }
    const previous = this.state.pendingMessageIds;
    return pending.size === previous.length && previous.every((id) => pending.has(id))
      ? previous
      : [...pending];
  }

  acceptMessage(message: ChatMessage) {
    const current = this.state.messages;
    const index = this.positions.get(message.id);
    const previous = index === undefined ? undefined : current[index];
    if (previous && previous.revision >= message.revision) return;

    let messages: ChatMessage[];
    if (previous && previous.sequence === message.sequence) {
      messages = current.slice();
      messages[index!] = message;
    } else if (
      !previous &&
      (!current.length || message.sequence >= current[current.length - 1]!.sequence)
    ) {
      messages = current.concat(message);
      this.positions.set(message.id, current.length);
    } else {
      // 迟到的旧行动或次序修订可能改变后续所有位置。
      messages = mergeMessages(current, [message]);
      this.reindexMessages(messages);
    }
    const streams = this.state.streams.some((stream) => stream.id === message.id)
      ? this.state.streams.filter((stream) => stream.id !== message.id)
      : this.state.streams;
    const pendingMessageIds = this.nextPendingMessageIds(messages, [message.id]);
    this.publish({
      messages,
      streams,
      timeline: this.timeline.update(messages, this.state.runs, streams),
      pendingMessageIds,
    });
  }

  acceptRun(run: AgentRun) {
    const current = this.state.runs;
    const index = this.runPositions.get(run.id);
    const previous = index === undefined ? undefined : current[index];
    if (previous && previous.revision >= run.revision) return;

    let runs: AgentRun[];
    if (previous && previous.sequence === run.sequence) {
      runs = current.slice();
      runs[index!] = run;
    } else if (
      !previous &&
      (!current.length || run.sequence >= current[current.length - 1]!.sequence)
    ) {
      runs = current.concat(run);
      this.runPositions.set(run.id, current.length);
    } else {
      runs = mergeRuns(current, [run]);
      this.reindexRuns(runs);
    }
    const streams =
      run.status !== "running" && this.state.streams.some((stream) => stream.sourceRunId === run.id)
        ? this.state.streams.filter((stream) => stream.sourceRunId !== run.id)
        : this.state.streams;
    this.publish({
      runs,
      streams,
      timeline: this.timeline.update(this.state.messages, runs, streams),
    });
  }

  acceptStream(stream: StreamingMessage) {
    if (this.positions.has(stream.id)) return;
    const runIndex = this.runPositions.get(stream.sourceRunId);
    const sourceRun = runIndex === undefined ? undefined : this.state.runs[runIndex];
    if (sourceRun && sourceRun.status !== "running") return;

    const current = this.state.streams;
    const index = current.findIndex((item) => item.id === stream.id);
    if (index >= 0 && sameStream(current[index]!, stream)) return;
    const streams =
      index >= 0
        ? current.map((item, itemIndex) => (itemIndex === index ? stream : item))
        : current.concat(stream);
    this.publish({
      streams,
      timeline: this.timeline.update(this.state.messages, this.state.runs, streams),
    });
  }

  clearStreams(sourceRunId: string, streamId?: string) {
    const streams = this.state.streams.filter(
      (stream) =>
        stream.sourceRunId !== sourceRunId || (streamId !== undefined && stream.id !== streamId),
    );
    if (streams.length === this.state.streams.length) return;
    this.publish({
      streams,
      timeline: this.timeline.update(this.state.messages, this.state.runs, streams),
    });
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
    if (event.type === "run") {
      this.acceptRun(event.run);
      return;
    }
    if (event.type === "stream") {
      this.acceptStream(event.stream);
      return;
    }
    if (event.type === "stream_end") {
      this.clearStreams(event.sourceRunId, event.streamId);
      return;
    }
    const index = this.runPositions.get(event.runId);
    const previous = index === undefined ? undefined : this.state.runs[index];
    const updated = applyRunEvent(previous, event);
    if (updated !== previous) this.acceptRun(updated);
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
      const runs = mergeRuns(this.state.runs, page.runs);
      this.reindexMessages(messages);
      this.reindexRuns(runs);
      const pendingMessageIds = this.nextPendingMessageIds(
        messages,
        page.messages.map((message) => message.id),
      );
      this.publish({
        messages,
        runs,
        timeline: this.timeline.update(messages, runs, this.state.streams),
        pendingMessageIds,
        hasMore: page.hasMore,
      });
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
