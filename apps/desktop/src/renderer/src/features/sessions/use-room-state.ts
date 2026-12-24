import type { LaunchState } from "@jointarp/core/shared/launch";
import type { RoomEntity, RoomReplica } from "@jointarp/core/shared/room-state";
import { publicDocumentType, type Character } from "@jointarp/module/character";
import type { ModuleDocument } from "@shared/desktop-api";
import { keepPreviousData, useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";

import { desktopOrpc, desktopRpc } from "../../desktop-rpc";
import { localRoomModuleLoader } from "./local-room-module";
import { roomConnection } from "./room-connection";
import { computedDraftView, roomDraftIdentity } from "./room-draft-view";
import { workbenchReferenceEntities, restoreWorkbenchReferencePreviews } from "./room-launch-view";

const launchPreviewError = new Error("开局资料计算失败，请重试");

export function useRoomReplica(roomId: string) {
  const connection = roomConnection(desktopRpc.game, roomId, localRoomModuleLoader);
  useEffect(() => connection.retain(), [connection]);
  return useSyncExternalStore(connection.subscribe, () => connection.getSnapshot().replica);
}

/** 仅订阅房间副本中的局部切片，避免 chatActivity / metrics / map 变更触发无关组件重渲染。 */
export function useRoomReplicaSelector<T>(
  roomId: string,
  selector: (replica: RoomReplica | undefined) => T,
  isEqual: (a: T, b: T) => boolean = Object.is,
): T {
  const connection = roomConnection(desktopRpc.game, roomId, localRoomModuleLoader);
  useEffect(() => connection.retain(), [connection]);
  const cache = useRef<{ has: boolean; value: T }>({ has: false, value: undefined as T });
  const getSelection = () => {
    const next = selector(connection.getSnapshot().replica);
    if (cache.current.has && isEqual(cache.current.value, next)) return cache.current.value;
    cache.current = { has: true, value: next };
    return next;
  };
  return useSyncExternalStore(connection.subscribe, getSelection, getSelection);
}

export function useRoomError(roomId: string) {
  const connection = roomConnection(desktopRpc.game, roomId, localRoomModuleLoader);
  return useSyncExternalStore(connection.subscribe, () => connection.getSnapshot().error);
}

const documentCache = new WeakMap<RoomEntity, ModuleDocument>();
const characterCache = new WeakMap<
  RoomEntity,
  { document?: ModuleDocument; character: Character }
>();
const documentsCache = new WeakMap<RoomReplica["entities"], ModuleDocument[]>();
export function roomEntitiesDocuments(entities: RoomReplica["entities"]): ModuleDocument[] {
  const cached = documentsCache.get(entities);
  if (cached) return cached;
  const documents = Object.values(entities).map((entity) => {
    const previous = documentCache.get(entity);
    if (previous) return previous;
    const document: ModuleDocument = {
      id: entity.id,
      revision: entity.revision,
      path: entity.document.path,
      title: entity.document.title,
      docType: entity.document.docType,
      contentType: entity.document.contentType,
      valid: entity.document.valid,
      values: entity.document.values,
    };
    documentCache.set(entity, document);
    return document;
  });
  documentsCache.set(entities, documents);
  return documents;
}
export function roomDocuments(replica: RoomReplica): ModuleDocument[] {
  return roomEntitiesDocuments(replica.entities);
}

export function useRoomSession(roomId: string, debug = false) {
  const client = useQueryClient();
  const connection = roomConnection(desktopRpc.game, roomId, localRoomModuleLoader);
  const resources = useSyncExternalStore(
    connection.subscribe,
    () => connection.getSnapshot().resources,
  );
  const publicDocumentTypes = resources?.documentTypes.map(publicDocumentType);
  const debugOptions = desktopOrpc.sessions.load.queryOptions({ input: { id: roomId } });
  const local = useQuery({ ...debugOptions, enabled: debug, staleTime: Infinity });
  const sessionSlice = useRoomReplicaSelector(
    roomId,
    (replica) =>
      replica
        ? {
            room: replica.sections.room,
            entities: replica.entities,
            documentRevision: replica.documentRevision,
          }
        : undefined,
    (a, b) =>
      a === b ||
      (a !== undefined &&
        b !== undefined &&
        a.room === b.room &&
        a.entities === b.entities &&
        a.documentRevision === b.documentRevision),
  );
  const syncError = useRoomError(roomId);
  const revision = sessionSlice?.documentRevision;
  useEffect(() => {
    if (debug) void client.invalidateQueries({ queryKey: debugOptions.queryKey });
  }, [client, roomId, debug, revision]);
  // 文档版本推进后立即回收该房间的过期版本文档缓存，避免旧版本对象在 React Query 中滞留 5 分钟。
  useEffect(() => {
    if (revision === undefined || revision <= 0) return;
    client.removeQueries({
      queryKey: ["room-document"],
      predicate: (query) =>
        query.queryKey[2] === roomId &&
        typeof query.queryKey[4] === "number" &&
        query.queryKey[4] < revision,
    });
  }, [client, roomId, revision]);
  const data = (() => {
    if (debug) return local.data;
    return resources && publicDocumentTypes && sessionSlice
      ? {
          ...resources,
          documentTypes: publicDocumentTypes,
          room: sessionSlice.room,
          documents: roomEntitiesDocuments(sessionSlice.entities),
        }
      : undefined;
  })();
  const error = (debug ? local.error : undefined) ?? syncError;
  return {
    data,
    error,
    isPending: !data && !error,
    isSuccess: !!data,
    refetch: () => {
      roomConnection(desktopRpc.game, roomId, localRoomModuleLoader).reconnect();
      if (debug) return local.refetch();
    },
  };
}

export function useRoomLaunch(roomId: string) {
  const client = useQueryClient();
  const syncError = useRoomError(roomId);
  const launchSlice = useRoomReplicaSelector(
    roomId,
    (replica) =>
      replica
        ? {
            launch: replica.sections.launch,
            entities: replica.entities,
            viewerId: replica.sections.viewerId,
            documentRevision: replica.documentRevision,
          }
        : undefined,
    (a, b) =>
      a === b ||
      (a !== undefined &&
        b !== undefined &&
        a.launch === b.launch &&
        a.entities === b.entities &&
        a.viewerId === b.viewerId &&
        a.documentRevision === b.documentRevision),
  );
  const connection = roomConnection(desktopRpc.game, roomId, localRoomModuleLoader);
  const resources = useSyncExternalStore(
    connection.subscribe,
    () => connection.getSnapshot().resources,
  );
  const publicDocumentTypes = resources?.documentTypes.map(publicDocumentType);
  const draft = launchSlice?.launch?.draftView;
  const draftIdentity = draft ? roomDraftIdentity(roomId, draft) : undefined;
  const draftDocument = useQuery({
    queryKey: [
      "room-draft",
      draftIdentity,
      resources?.baseline.version,
      launchSlice?.documentRevision,
      draft,
    ],
    queryFn: ({ signal }) => connection.loadDraft(draft!, signal),
    enabled: !!draft && !!resources,
    placeholderData: (previous, query) =>
      query?.queryKey[1] === draftIdentity ? previous : undefined,
    staleTime: Infinity,
    gcTime: 0,
  });
  const [previousDraft, setPreviousDraft] = useState<{
    identity: string;
    document: ModuleDocument;
  }>();
  const validDraft = draftIdentity && draftDocument.data?.valid ? draftDocument.data : undefined;
  if (draftIdentity && validDraft) {
    if (previousDraft?.identity !== draftIdentity || previousDraft.document !== validDraft)
      setPreviousDraft({ identity: draftIdentity, document: validDraft });
  } else if (previousDraft && previousDraft.identity !== draftIdentity) {
    setPreviousDraft(undefined);
  }
  const detailEntities = (() => {
    if (!launchSlice) return [];
    const selected = new Map<string, RoomEntity>();
    const entities = Object.values(launchSlice.entities);
    const characters = new Map(
      entities.flatMap((entity) =>
        entity.character ? [[entity.character.id, entity] as const] : [],
      ),
    );
    for (const id of launchSlice.launch?.characterIds ?? []) {
      const entity = characters.get(id);
      if (entity) selected.set(entity.id, entity);
    }
    for (const entity of workbenchReferenceEntities(launchSlice.launch, launchSlice.entities))
      selected.set(entity.id, entity);
    return [...selected.values()];
  })();
  // 可见选角与工作台预览需要本地背景；同一实体与资料面板共用查询键。
  const details = useQueries({
    queries: detailEntities.map((entity) => ({
      queryKey: [
        "room-document",
        launchSlice!.viewerId,
        roomId,
        entity.document.path,
        launchSlice!.documentRevision,
      ],
      queryFn: ({ signal }: { signal: AbortSignal }) => connection.loadDocument(entity, signal),
      placeholderData: keepPreviousData,
      staleTime: Infinity,
      gcTime: 5 * 60_000,
    })),
    combine: (results) => ({
      documents: results.map((query) => query.data),
      error: results.find((query) => query.error)?.error,
      invalid: results.some((query) => query.data && !query.data.valid),
      isFetching: results.some((query) => query.isFetching),
    }),
  });
  // 计算暂时失败时沿用同一房间、同一路径上次有效的预览。
  const [previous, setPrevious] = useState(() => ({
    roomId,
    documents: new Map<string, ModuleDocument>(),
  }));
  const documents = new Map<string, ModuleDocument>();
  for (const [index, entity] of detailEntities.entries()) {
    const path = entity.document.path;
    const document = details.documents[index];
    const current = document?.valid
      ? document
      : previous.roomId === roomId
        ? previous.documents.get(path)
        : undefined;
    if (current) documents.set(path, current);
  }
  if (
    previous.roomId !== roomId ||
    previous.documents.size !== documents.size ||
    Array.from(documents).some(([path, document]) => previous.documents.get(path) !== document)
  ) {
    setPrevious({ roomId, documents });
  }
  const data = ((): LaunchState | null | undefined => {
    if (!launchSlice || !resources || !publicDocumentTypes) return undefined;
    const launch = launchSlice.launch;
    if (!launch) return null;
    if (!resources.launchConfig) return null;
    const currentDetails = new Map<string, ModuleDocument>();
    for (const entity of detailEntities) {
      const current = documents.get(entity.document.path);
      if (current) currentDetails.set(entity.id, current);
    }
    const charactersById = new Map(
      Object.values(launchSlice.entities).flatMap((entity) =>
        entity.character ? [[entity.character.id, entity] as const] : [],
      ),
    );
    const characters = launch.characterIds.flatMap((id): Character[] => {
      const entity = charactersById.get(id);
      if (!entity?.character) return [];
      const document = currentDetails.get(entity.id);
      const cached = characterCache.get(entity);
      if (cached && cached.document === document) return [cached.character];
      const character = {
        ...entity.character,
        name: document?.title ?? "正在读取角色…",
        description: document?.description ?? "",
        body: document?.body,
        image: document?.image,
        avatar: document?.avatar,
        fieldErrors: document?.fieldErrors,
        displayValues: document?.displayValues,
        displayErrors: document?.displayErrors,
        values: document?.values ?? {},
      };
      characterCache.set(entity, { document, character });
      return [character];
    });
    const references = roomEntitiesDocuments(launchSlice.entities).map(
      (document) => currentDetails.get(document.id!) ?? document,
    );
    return {
      ...launch,
      ...(launch.workbench
        ? {
            workbench: restoreWorkbenchReferencePreviews(
              launch.workbench,
              launch.progress.workbench?.stage ?? 0,
              references,
            ),
          }
        : {}),
      config: resources.launchConfig,
      types: publicDocumentTypes,
      ...(launch.draftView
        ? {
            draftView: computedDraftView(
              launch.draftView,
              validDraft ??
                (previousDraft?.identity === draftIdentity ? previousDraft?.document : undefined),
            ),
          }
        : {}),
      openingMessage: undefined,
      characters,
      references,
    };
  })();
  const previewError =
    details.error ??
    (draft ? draftDocument.error : undefined) ??
    (details.invalid || (draft && draftDocument.data && !draftDocument.data.valid)
      ? launchPreviewError
      : undefined);
  const error = syncError ?? previewError;
  return {
    data,
    error,
    isPending: data === undefined && !error,
    isSuccess: data !== undefined,
    isFetching: details.isFetching || (!!draft && draftDocument.isFetching),
    refetch: async () => {
      const keys: readonly unknown[][] = [
        ["room-document", launchSlice?.viewerId, roomId],
        ...(draftIdentity ? [["room-draft", draftIdentity]] : []),
      ];
      if (previewError)
        await Promise.all(keys.map((queryKey) => client.cancelQueries({ queryKey })));
      connection.reconnect(Boolean(previewError));
      if (connection.getSnapshot().resources)
        await Promise.all(
          keys.map((queryKey) => client.refetchQueries({ queryKey, type: "active" })),
        );
    },
  };
}
