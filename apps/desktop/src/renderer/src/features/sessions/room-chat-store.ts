import { sameStreamMetadata } from "@jointarp/core/shared/agent-message";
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

const noStreams: StreamingMessage[] = [];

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

/** 消息、运行记录、流式草稿、提交模式和待提交集合的唯一状态归属，统一合并通知、响应和历史。 */
export class RoomChatStore {
  private state = emptyRoomChat();
  private positions = new Map<string, number>();
  private runPositions = new Map<string, number>();
  private timeline = new ChatTimeline();
  // 关闭时只保留最新草稿，切回时无需等下一帧或重连。
  private drafts: StreamingMessage[] = [];
  private streamingOutput = false;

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
  private publishTimeline(change: Partial<RoomChatSnapshot>, textUpdate?: StreamingMessage) {
    const streams = this.streamingOutput ? this.drafts : noStreams;
    const patched = textUpdate && this.timeline.replaceStreamText(textUpdate);
    const timeline =
      patched ??
      this.timeline.update(
        change.messages ?? this.state.messages,
        change.runs ?? this.state.runs,
        streams,
      );
    this.publish({ ...change, streams, timeline });
  }

  setStreamingOutput(enabled: boolean) {
    if (this.streamingOutput === enabled) return;
    this.streamingOutput = enabled;
    if (this.drafts.length) this.publishTimeline({});
  }

  initialize(page: Omit<RoomChatSnapshot, "initialized" | "timeline">) {
    this.reindexMessages(page.messages);
    this.reindexRuns(page.runs);
    this.drafts = page.streams.filter((stream) => !this.positions.has(stream.id));
    this.beforeSequence = page.messages[0]?.sequence;
    const submissionMode = this.acceptSubmissionMode(page.submissionMode);
    this.publishTimeline({
      messages: page.messages,
      runs: page.runs,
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
    this.drafts = [];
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
    this.removeDrafts((stream) => stream.id === message.id);
    this.publishTimeline({
      messages,
      pendingMessageIds: this.nextPendingMessageIds(messages, [message.id]),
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
    if (run.status !== "running") this.removeDrafts((stream) => stream.sourceRunId === run.id);
    this.publishTimeline({ runs });
  }

  acceptStream(stream: StreamingMessage) {
    if (this.positions.has(stream.id)) return;
    const runIndex = this.runPositions.get(stream.sourceRunId);
    const sourceRun = runIndex === undefined ? undefined : this.state.runs[runIndex];
    if (sourceRun && sourceRun.status !== "running") return;

    const current = this.drafts;
    const index = current.findIndex((item) => item.id === stream.id);
    const previous = current[index];
    const textOnly = previous && sameStreamMetadata(previous, stream);
    if (textOnly && previous.text === stream.text) return;
    this.drafts =
      index >= 0
        ? current.map((item, itemIndex) => (itemIndex === index ? stream : item))
        : current.concat(stream);
    if (this.streamingOutput) this.publishTimeline({}, textOnly ? stream : undefined);
  }

  private removeDrafts(matches: (stream: StreamingMessage) => boolean) {
    if (!this.drafts.some(matches)) return false;
    this.drafts = this.drafts.filter((stream) => !matches(stream));
    return true;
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
    if (event.stream) this.acceptStream(event.stream);
    else {
      const removed = this.removeDrafts(
        (stream) =>
          stream.sourceRunId === event.sourceRunId &&
          (!event.draftId || stream.id === event.draftId),
      );
      if (removed && this.streamingOutput) this.publishTimeline({});
    }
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
      this.publishTimeline({
        messages,
        runs,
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
