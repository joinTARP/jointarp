import type { ChatMessage } from "@jointarp/core/shared/game";

import { diceSegments, indexDice } from "./dice-timeline";

export interface ChatTimelineEntry {
  key: string;
  message: ChatMessage;
  grouped: boolean;
  detailsMessage?: ChatMessage;
}

/** 每个源消息结束时的可见行数和原始前驱。隐藏消息也会打断连续分组。 */
interface TimelineBoundary {
  end: number;
  previous?: ChatMessage;
}

export class ChatTimeline {
  private boundaries: TimelineBoundary[] = [];
  private dice = indexDice([]);
  private entries: ChatTimelineEntry[] = [];

  /** 只有单条原位更新或尾部追加才能沿用旧索引。 */
  update(messages: ChatMessage[], changedIndex?: number, previousMessage?: ChatMessage) {
    const changed = changedIndex === undefined ? undefined : messages[changedIndex];
    // 重试会解绑旧骰子，迟到的主持消息也可能关联已显示的骰子。
    const rebuild =
      !changed ||
      changed.kind === "dice" ||
      previousMessage?.kind === "dice" ||
      (previousMessage && previousMessage.kind !== changed.kind) ||
      (changed.kind === "assistant" &&
        (this.dice.missingSources.has(changed.id) ||
          (previousMessage?.kind === "assistant" &&
            previousMessage.attemptId !== changed.attemptId)));
    const start = rebuild ? 0 : (changedIndex ?? 0);
    if (rebuild) {
      this.dice = indexDice(messages);
      this.boundaries = [];
    }
    const boundary = this.boundaries[start - 1];
    const entries = rebuild ? [] : this.entries.slice();
    let end = boundary?.end ?? 0;
    let previous = boundary?.previous;
    for (let index = start; index < messages.length; index++) {
      const original = messages[index];
      if (!this.dice.embedded.has(original.id)) {
        const segments = diceSegments(original, this.dice.linked.get(original.id));
        let showDetails = true;
        for (const { key, message } of segments) {
          const prior = previous;
          previous = message;
          if (hidden(message)) continue;
          const detailsMessage = message.kind === "assistant" && showDetails ? original : undefined;
          if (detailsMessage) showDetails = false;
          const grouped = groupedWithPrevious(message, prior);
          const old = this.entries[end];
          if (
            old &&
            old.key === key &&
            old.message === message &&
            old.grouped === grouped &&
            old.detailsMessage === detailsMessage
          )
            entries[end++] = old;
          else entries[end++] = { key, message, grouped, detailsMessage };
        }
      }
      const oldBoundary = this.boundaries[index];
      // 分组只依赖紧邻的前驱。行数和前驱都恢复原值后，余下的行可直接沿用。
      if (oldBoundary && oldBoundary.end === end && oldBoundary.previous === previous) {
        this.entries = entries;
        return entries;
      }
      this.boundaries[index] = { end, previous };
    }
    entries.length = end;
    this.entries = entries;
    return entries;
  }
}

export function chatTimeline(messages: ChatMessage[]): ChatTimelineEntry[] {
  return new ChatTimeline().update(messages);
}

function hidden(message: ChatMessage) {
  return (
    (message.kind === "assistant" &&
      message.internal &&
      (message.status === "complete" ||
        (message.status === "running" && Boolean(message.companionId)))) ||
    (message.kind === "card" && message.card.type === "ready")
  );
}

function groupedWithPrevious(message: ChatMessage, previous?: ChatMessage) {
  const continuousNarration =
    message.kind === "scripted" &&
    previous?.kind === "scripted" &&
    message.speakerPath === previous.speakerPath;
  if (!previous || message.kind === "assistant" || previous.kind !== message.kind) return false;
  const created = new Date(message.createdAt);
  const prior = new Date(previous.createdAt);
  return (
    previous.senderId === message.senderId &&
    previous.nickname === message.nickname &&
    (message.kind !== "player" ||
      previous.kind !== "player" ||
      previous.chatOnly === message.chatOnly) &&
    (message.kind !== "scripted" || continuousNarration) &&
    (previous.status === "complete" || (continuousNarration && previous.status === "running")) &&
    (message.status === "complete" || (continuousNarration && message.status === "running")) &&
    !message.pendingAgent &&
    created.toDateString() === prior.toDateString() &&
    created.getTime() >= prior.getTime() &&
    created.getTime() - prior.getTime() < 5 * 60_000
  );
}
