import { chatText } from "@jointarp/core/shared/agent-message";
import type { ChatMessage } from "@jointarp/core/shared/game";

import type { TtsSpeaker } from "./tts";
import { ttsTextLimit } from "./tts";

/** 朗读公开正文，移除展示协议、代码和图片地址。 */
export function speechText(source: string): string {
  return source
    .replace(/```[^\n]*\n[\s\S]*?(?:```|$)|~~~[^\n]*\n[\s\S]*?(?:~~~|$)/gu, "")
    .replace(/\[\[([^\]]+)\]\]/gu, (_, path: string) =>
      path
        .split("/")
        .at(-1)!
        .replace(/\.(json|toml|md)$/iu, ""),
    )
    .replace(/!\[[^\]]*\]\([^)]*\)/gu, "")
    .replace(/\[([^\]]+)\]\([^)]*\)/gu, "$1")
    .replace(/<[^>]*>/gu, "")
    .replace(/^\s*(?:#{1,6}\s+|>\s*|[-*+]\s+|\d+[.)]\s+)/gmu, "")
    .replace(/[*_~`]/gu, "")
    .replace(/https?:\/\/\S+/gu, "")
    .replace(/&amp;/gu, "&")
    .replace(/&lt;/gu, "小于")
    .replace(/&gt;/gu, "大于")
    .replace(/\n{3,}/gu, "\n\n")
    .trim();
}

function messageSpeechText(message: ChatMessage): string {
  if (message.kind === "card" || message.kind === "dice") return "";
  return speechText(chatText(message));
}

export interface SpeechPart {
  text: string;
  speaker: TtsSpeaker;
  key: string;
  name?: string;
}

/** 语音使用已提交的作者身份，每条发言独立朗读。 */
function messageSpeechParts(message: ChatMessage, playerPaths?: ReadonlySet<string>): SpeechPart[] {
  if (
    message.kind !== "scripted" &&
    (message.kind !== "message" || message.author.kind === "player")
  )
    return [];
  const text = messageSpeechText(message);
  if (!text) return [];
  const author = message.kind === "message" ? message.author : undefined;
  const path =
    message.kind === "scripted"
      ? message.speakerPath
      : author?.kind === "npc" && !playerPaths?.has(author.path ?? "")
        ? author.path
        : undefined;
  const companion = author?.kind === "companion" ? author.id : undefined;
  return [
    {
      text,
      key: "0",
      ...(path && author ? { name: author.label } : {}),
      speaker: {
        roomId: message.roomId,
        kind: companion ? "companion" : path ? "npc" : "host",
        id: companion ?? path ?? "",
      },
    },
  ];
}

/** 优先按句断开，超长句按 Unicode 字符切开，并满足 RPC 字符数上限。 */
export function splitSpeechText(text: string): string[] {
  const result: string[] = [];
  let pending = "";
  for (const sentence of text.match(/[^。！？!?\n]+[。！？!?\n]*|[。！？!?\n]+/gu) ?? []) {
    if (pending.length + sentence.length > ttsTextLimit && pending.trim()) {
      result.push(pending.trim());
      pending = "";
    }
    for (const char of sentence) {
      if (pending.length + char.length > ttsTextLimit) {
        if (pending.trim()) result.push(pending.trim());
        pending = "";
      }
      pending += char;
    }
  }
  if (pending.trim()) result.push(pending.trim());
  return result;
}

/** 仅新完成的公开 AI / 剧本消息触发自动播报；重连重放不会再次触发。 */
export class AutomaticSpeechTracker {
  private seen = new Set<string>();
  seed(messages: readonly ChatMessage[]) {
    for (const message of messages) if (message.status !== "running") this.seen.add(message.id);
  }
  takeParts(
    message: ChatMessage,
    playerCharacterPaths?: ReadonlySet<string>,
  ): SpeechPart[] | undefined {
    if (message.status !== "complete" || this.seen.has(message.id)) return;
    this.seen.add(message.id);
    const parts = messageSpeechParts(message, playerCharacterPaths);
    return parts.length ? parts : undefined;
  }
}
