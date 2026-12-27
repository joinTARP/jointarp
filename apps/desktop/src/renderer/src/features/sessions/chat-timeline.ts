import type {
  AgentRun,
  ChatEvent,
  ChatMessage,
  PublicMessage,
  StreamingMessage,
} from "@jointarp/core/shared/game";

export type ChatTimelineEntry =
  | {
      kind: "message";
      key: string;
      message: ChatMessage;
      grouped: boolean;
      detailsRun?: AgentRun;
    }
  | {
      kind: "stream";
      key: string;
      stream: StreamingMessage;
      grouped: boolean;
      detailsRun?: AgentRun;
    }
  | {
      kind: "run";
      key: string;
      run: AgentRun;
      grouped: false;
      detailsRun?: AgentRun;
    };

type GroupableItem =
  | {
      kind: "public";
      author: PublicMessage["author"];
      intent: PublicMessage["intent"];
      createdAt: string;
      pendingAgent?: boolean;
    }
  | {
      kind: "scripted";
      senderId: string;
      nickname: string;
      speakerPath?: string;
      status: ChatMessage["status"];
      createdAt: string;
    };

function sameEntry(a: ChatTimelineEntry, b: ChatTimelineEntry): boolean {
  if (a.kind !== b.kind || a.grouped !== b.grouped || a.detailsRun !== b.detailsRun) return false;
  if (a.kind === "message" && b.kind === "message") return a.message === b.message;
  if (a.kind === "stream" && b.kind === "stream") return a.stream === b.stream;
  if (a.kind === "run" && b.kind === "run") return a.run === b.run;
  return false;
}

function isAbnormalTerminal(run: AgentRun): boolean {
  return (
    !run.internal &&
    (run.status === "failed" || run.status === "cancelled" || run.status === "interrupted")
  );
}

function isActiveRun(run: AgentRun): boolean {
  return !run.internal && (run.status === "running" || run.status === "queued");
}

function hiddenMessage(message: ChatMessage): boolean {
  return message.kind === "card" && message.card.type === "ready";
}

export function marksChatUnread(event: ChatEvent): boolean {
  return (
    (event.type === "message" && !hiddenMessage(event.message)) ||
    (event.type === "run" && isAbnormalTerminal(event.run))
  );
}

function asGroupable(message: ChatMessage): GroupableItem | undefined {
  if (message.kind === "message")
    return {
      kind: "public",
      author: message.author,
      intent: message.intent,
      createdAt: message.createdAt,
      pendingAgent: message.pendingAgent,
    };
  if (message.kind === "scripted")
    return {
      kind: "scripted",
      senderId: message.senderId,
      nickname: message.nickname,
      speakerPath: message.speakerPath,
      status: message.status,
      createdAt: message.createdAt,
    };
  return undefined;
}

function streamGroupable(stream: StreamingMessage): GroupableItem {
  return {
    kind: "public",
    author: stream.author,
    intent: stream.intent,
    createdAt: stream.createdAt,
  };
}

function sameWindow(createdAt: string, priorCreatedAt: string): boolean {
  const created = new Date(createdAt);
  const prior = new Date(priorCreatedAt);
  return (
    created.toDateString() === prior.toDateString() &&
    created.getTime() >= prior.getTime() &&
    created.getTime() - prior.getTime() < 5 * 60_000
  );
}

function groupedWithPrevious(
  current: GroupableItem | undefined,
  previous: GroupableItem | undefined,
  detailsRun: AgentRun | undefined,
): boolean {
  if (!current || !previous || detailsRun || current.kind !== previous.kind) return false;
  if (current.kind === "public" && previous.kind === "public") {
    return (
      !current.pendingAgent &&
      current.author.kind === previous.author.kind &&
      current.author.id === previous.author.id &&
      current.author.label === previous.author.label &&
      current.author.path === previous.author.path &&
      current.intent === previous.intent &&
      sameWindow(current.createdAt, previous.createdAt)
    );
  }
  if (current.kind === "scripted" && previous.kind === "scripted") {
    return (
      current.senderId === previous.senderId &&
      current.nickname === previous.nickname &&
      current.speakerPath === previous.speakerPath &&
      (previous.status === "complete" || previous.status === "running") &&
      (current.status === "complete" || current.status === "running") &&
      sameWindow(current.createdAt, previous.createdAt)
    );
  }
  return false;
}

export class ChatTimeline {
  private entries: ChatTimelineEntry[] = [];
  private previousByKey = new Map<string, ChatTimelineEntry>();

  // 正文变化不影响相邻分组或运行详情归属。保留上一帧的快照。
  replaceStreamText(stream: StreamingMessage) {
    const previous = this.previousByKey.get(stream.id);
    if (previous?.kind !== "stream") return;
    const index = this.entries.lastIndexOf(previous);
    if (index < 0) return;
    const next = { ...previous, stream };
    this.entries = this.entries.slice();
    this.entries[index] = next;
    this.previousByKey.set(stream.id, next);
    return this.entries;
  }

  update(
    messages: readonly ChatMessage[],
    runs: readonly AgentRun[] = [],
    streams: readonly StreamingMessage[] = [],
  ): ChatTimelineEntry[] {
    const runById = new Map<string, AgentRun>();
    const terminalRuns: AgentRun[] = [];
    const activeCandidates: AgentRun[] = [];
    for (const run of runs) {
      runById.set(run.id, run);
      if (isAbnormalTerminal(run)) terminalRuns.push(run);
      else if (isActiveRun(run)) activeCandidates.push(run);
    }
    terminalRuns.sort((a, b) => a.anchorSequence - b.anchorSequence || a.sequence - b.sequence);
    activeCandidates.sort((a, b) => a.sequence - b.sequence);

    const messageIds = new Set(messages.map((message) => message.id));
    const activeStreams = streams.filter((stream) => !messageIds.has(stream.id));
    const streamingRunIds = new Set(activeStreams.map((stream) => stream.sourceRunId));

    const claimedDetails = new Set<string>();
    const claimDetails = (sourceRunId: string | undefined): AgentRun | undefined => {
      if (!sourceRunId || claimedDetails.has(sourceRunId)) return undefined;
      const run = runById.get(sourceRunId);
      if (!run) return undefined;
      claimedDetails.add(sourceRunId);
      return run;
    };

    const nextEntries: ChatTimelineEntry[] = [];
    const push = (entry: ChatTimelineEntry) => {
      const previous = this.previousByKey.get(entry.key);
      nextEntries.push(previous && sameEntry(previous, entry) ? previous : entry);
    };

    let terminalIndex = 0;
    let previousGroupable: GroupableItem | undefined;

    const flushTerminalRunsBefore = (sequence: number) => {
      while (
        terminalIndex < terminalRuns.length &&
        terminalRuns[terminalIndex]!.anchorSequence < sequence
      ) {
        const run = terminalRuns[terminalIndex++]!;
        push({
          kind: "run",
          key: run.id,
          run,
          grouped: false,
          detailsRun: claimDetails(run.id),
        });
        previousGroupable = undefined;
      }
    };

    for (const message of messages) {
      flushTerminalRunsBefore(message.sequence);
      if (hiddenMessage(message)) {
        // 隐藏消息（如准备卡）仍打断连续分组。
        previousGroupable = undefined;
        continue;
      }
      const detailsRun = message.kind === "message" ? claimDetails(message.sourceRunId) : undefined;
      const currentGroupable = asGroupable(message);
      const grouped = groupedWithPrevious(currentGroupable, previousGroupable, detailsRun);
      push({
        kind: "message",
        key: message.id,
        message,
        grouped,
        detailsRun,
      });
      previousGroupable = currentGroupable;
    }

    flushTerminalRunsBefore(Number.POSITIVE_INFINITY);

    for (const stream of activeStreams) {
      const detailsRun = claimDetails(stream.sourceRunId);
      const currentGroupable = streamGroupable(stream);
      const grouped = groupedWithPrevious(currentGroupable, previousGroupable, detailsRun);
      push({
        kind: "stream",
        key: stream.id,
        stream,
        grouped,
        detailsRun,
      });
      previousGroupable = currentGroupable;
    }

    for (const run of activeCandidates) {
      // 正在打字的运行由流式消息承接，避免底部再挂一个重复的呼吸点。
      if (run.status === "running" && streamingRunIds.has(run.id)) continue;
      push({
        kind: "run",
        key: run.id,
        run,
        grouped: false,
        detailsRun: claimDetails(run.id),
      });
    }

    if (
      nextEntries.length === this.entries.length &&
      nextEntries.every((entry, index) => entry === this.entries[index])
    )
      return this.entries;

    this.entries = nextEntries;
    this.previousByKey = new Map(nextEntries.map((entry) => [entry.key, entry]));
    return nextEntries;
  }
}

export function chatTimeline(
  messages: readonly ChatMessage[],
  runs: readonly AgentRun[] = [],
  streams: readonly StreamingMessage[] = [],
): ChatTimelineEntry[] {
  return new ChatTimeline().update(messages, runs, streams);
}
