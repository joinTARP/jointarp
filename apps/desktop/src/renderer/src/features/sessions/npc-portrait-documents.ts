import { visibleAgentMessages, publicAssistantText } from "@jointarp/core/shared/agent-message";
import type { ChatMessage } from "@jointarp/core/shared/game";
import { parseNarrative } from "@jointarp/core/shared/narrative";
import { documentIdentity } from "@jointarp/module/document-path";
import type { ModuleDocument } from "@shared/desktop-api";

const messageNpcPathsCache = new WeakMap<
  ChatMessage,
  { playerNamesKey: string; paths: readonly string[] }
>();

function extractMessageNpcPaths(
  message: ChatMessage,
  playerNames: ReadonlySet<string>,
  playerNamesKey: string,
): readonly string[] {
  const cached = messageNpcPathsCache.get(message);
  if (cached && cached.playerNamesKey === playerNamesKey) return cached.paths;
  const found: string[] = [];
  if (message.kind === "scripted" && message.speakerPath) {
    found.push(documentIdentity(message.speakerPath));
  } else if (message.kind === "assistant" && !message.internal && !message.companionId) {
    for (const item of visibleAgentMessages(message)) {
      for (const segment of parseNarrative(publicAssistantText(item), playerNames)) {
        if (segment.kind === "npc" && segment.path) found.push(segment.path);
      }
    }
  }
  messageNpcPathsCache.set(message, { playerNamesKey, paths: found });
  return found;
}

/** 只选取实际发言的文档，图片和名称仍须读取玩家可见投影。 */
export function npcPortraitDocuments(
  messages: readonly ChatMessage[],
  documents: readonly ModuleDocument[],
  playerNames: ReadonlySet<string> = new Set(),
): ModuleDocument[] {
  const playerNamesKey = playerNames.size ? [...playerNames].sort().join("\0") : "";
  const paths = new Set<string>();
  for (const message of messages) {
    for (const path of extractMessageNpcPaths(message, playerNames, playerNamesKey)) {
      paths.add(path);
    }
  }
  if (!paths.size) return [];
  return documents.filter((document) => paths.has(documentIdentity(document.path)));
}
