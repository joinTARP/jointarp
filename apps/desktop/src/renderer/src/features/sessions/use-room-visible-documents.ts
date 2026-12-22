import type { ChatMessage } from "@jointarp/core/shared/game";
import { documentIdentity } from "@jointarp/module/document-path";
import type { ModuleDocument } from "@shared/desktop-api";
import { keepPreviousData, useQueries } from "@tanstack/react-query";
import { useMemo, useSyncExternalStore } from "react";

import { desktopRpc } from "../../desktop-rpc";
import { localRoomModuleLoader } from "./local-room-module";
import { npcPortraitDocuments } from "./npc-portrait-documents";
import { roomConnection } from "./room-connection";
import { useRoomReplicaSelector } from "./use-room-state";

/** 仅加载调用方正在使用的资料，查询与详情面板共享，版本更新立即撤下受控可见性文档。 */
export function useRoomDocumentViews(roomId: string, documents: readonly ModuleDocument[]) {
  const slice = useRoomReplicaSelector(
    roomId,
    (replica) =>
      replica
        ? {
            entities: replica.entities,
            viewerId: replica.sections.viewerId,
            documentRevision: replica.documentRevision,
          }
        : undefined,
    (a, b) =>
      a === b ||
      (a !== undefined &&
        b !== undefined &&
        a.entities === b.entities &&
        a.viewerId === b.viewerId &&
        a.documentRevision === b.documentRevision),
  );
  const entities = useMemo(() => {
    if (!slice || !documents.length) return [];
    const paths = new Set(documents.map((document) => documentIdentity(document.path)));
    return Object.values(slice.entities).filter((entity) =>
      paths.has(documentIdentity(entity.document.path)),
    );
  }, [slice, documents]);
  const connection = roomConnection(desktopRpc.game, roomId, localRoomModuleLoader);
  const resources = useSyncExternalStore(
    connection.subscribe,
    () => connection.getSnapshot().resources,
  );
  const guardedTypes = useMemo(() => {
    if (!resources) return null;
    return new Set(
      resources.documentTypes
        .filter((type) => type.displayWhen !== undefined)
        .map((type) => type.id),
    );
  }, [resources]);
  return useQueries({
    queries: entities.map((entity) => {
      const guarded =
        guardedTypes === null ||
        (entity.document.docType ? guardedTypes.has(entity.document.docType) : false);
      return {
        queryKey: [
          "room-document",
          slice!.viewerId,
          roomId,
          entity.document.path,
          slice!.documentRevision,
        ],
        queryFn: ({ signal }: { signal: AbortSignal }) => connection.loadDocument(entity, signal),
        placeholderData: guarded ? undefined : keepPreviousData,
        staleTime: Infinity,
        gcTime: 5 * 60_000,
      };
    }),
    combine: (queries) => ({
      documents: queries.flatMap((query) => (query.data ? [query.data] : [])),
      isPending: queries.some((query) => query.isPending),
      error: queries.find((query) => query.error)?.error,
      refetch: () => Promise.all(queries.map((query) => query.refetch())),
    }),
  });
}

export function useRoomVisibleDocuments(roomId: string, documents: readonly ModuleDocument[]) {
  return useRoomDocumentViews(roomId, documents).documents;
}

/** 按发言中的路径按需读取公开投影，不扫描其他角色的别名。 */
export function useRoomNpcDocuments(
  roomId: string,
  messages: readonly ChatMessage[],
  documents: readonly ModuleDocument[],
  playerNames: ReadonlySet<string>,
) {
  const selected = useMemo(
    () => npcPortraitDocuments(messages, documents, playerNames),
    [messages, documents, playerNames],
  );
  const visible = useRoomVisibleDocuments(roomId, selected);
  return useMemo(() => visible.filter((document) => document.visible !== false), [visible]);
}
