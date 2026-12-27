import type { ChatMessage, StreamingMessage } from "@jointarp/core/shared/game";
import { documentIdentity } from "@jointarp/module/document-path";
import type { ModuleDocument } from "@shared/desktop-api";

/** 只选取实际发言（含流式草稿）的文档，图片和名称仍须读取玩家可见投影。 */
export function npcPortraitDocuments(
  messages: readonly ChatMessage[],
  documents: readonly ModuleDocument[],
  playerPaths: ReadonlySet<string> = new Set(),
  streams: readonly StreamingMessage[] = [],
): ModuleDocument[] {
  const paths = new Set<string>();
  const addNpcPath = (path: string | undefined) => {
    if (path && !playerPaths.has(documentIdentity(path))) paths.add(documentIdentity(path));
  };
  for (const message of messages) {
    if (message.kind === "scripted" && message.speakerPath)
      paths.add(documentIdentity(message.speakerPath));
    const author = message.kind === "message" ? message.author : undefined;
    if (author?.kind === "npc") addNpcPath(author.path);
  }
  for (const stream of streams) {
    if (stream.author.kind === "npc") addNpcPath(stream.author.path);
  }
  if (!paths.size) return [];
  return documents.filter((document) => paths.has(documentIdentity(document.path)));
}
