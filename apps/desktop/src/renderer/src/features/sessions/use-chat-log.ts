import type {
  ChatMessage,
  SubmissionModeSnapshot,
  SteeringSnapshot,
} from "@jointarp/core/shared/game";
import { AutomaticSpeechTracker, type SpeechPart } from "@shared/speech-text";
import {
  useCallback,
  useEffect,
  useEffectEvent,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";

import { withCleanup } from "../../with-cleanup";
import { errorMessage, type GameClient } from "./game-client";
import { localRoomModuleLoader } from "./local-room-module";
import { roomConnection } from "./room-connection";

export interface ChatLogActions {
  acceptMessage(message: ChatMessage): void;
  acceptSteering(snapshot: SteeringSnapshot): void;
  confirmSubmissionMode(snapshot: SubmissionModeSnapshot): void;
  reportError(message: string): void;
  requestSignal(): AbortSignal | undefined;
}

interface ChatLogOptions {
  client: GameClient;
  roomId: string;
  bottom: { current: boolean };
  onAssistantSettled?: () => void;
  onSpeechMessage?: (id: string, parts: SpeechPart[]) => void;
  playerCharacterNames?: ReadonlySet<string>;
  playerCharacterPaths?: ReadonlySet<string>;
}

/** 订阅权威聊天快照，仅保留分页反馈、未读和朗读等视图状态。 */
export function useChatLog({
  client,
  roomId,
  bottom,
  onAssistantSettled,
  onSpeechMessage,
  playerCharacterNames,
  playerCharacterPaths,
}: ChatLogOptions) {
  const shared = roomConnection(client, roomId, localRoomModuleLoader);
  const { snapshot, pendingIds } = useChatSnapshot(shared);
  const connection = useSyncExternalStore(shared.subscribe, shared.getConnectionSnapshot);
  const chatActivity = useSyncExternalStore(shared.subscribe, shared.getChatActivitySnapshot);
  const [error, reportError] = useState("");
  const [loadingHistory, setLoadingHistory] = useState(false);
  const [unread, setUnread] = useState(false);
  const lifecycle = useRef<AbortController | null>(null);
  const historyLock = useRef(false);
  const handleMessage = useEffectEvent((tracker: AutomaticSpeechTracker, message: ChatMessage) => {
    const spoken = tracker.takeParts(message, playerCharacterNames, playerCharacterPaths);
    if (spoken) onSpeechMessage?.(message.id, spoken);
    if (message.kind === "assistant" && message.status !== "running") onAssistantSettled?.();
  });

  useEffect(() => {
    const controller = new AbortController();
    lifecycle.current = controller;
    const speechTracker = new AutomaticSpeechTracker();
    let seeded = false;
    const seed = () => {
      const value = shared.getSnapshot();
      if (seeded || !value.initialized) return;
      speechTracker.seed(value.messages);
      seeded = true;
    };
    const off = shared.chat.subscribe(seed);
    const offChat = shared.onChat((event) => {
      if (event.type !== "message") return;
      if (!bottom.current) setUnread(true);
      handleMessage(speechTracker, event.message);
    });
    seed();
    const release = shared.retain();
    return () => {
      controller.abort();
      off();
      offChat();
      release();
    };
  }, [shared, bottom]);

  async function loadOlder() {
    if (historyLock.current) return;
    historyLock.current = true;
    setLoadingHistory(true);
    const signal = lifecycle.current?.signal;
    return withCleanup(
      async () => {
        try {
          await shared.chat.loadOlder(signal);
        } catch (reason) {
          if (!signal?.aborted) reportError(errorMessage(reason));
        }
      },
      () => {
        historyLock.current = false;
        if (!signal?.aborted) setLoadingHistory(false);
      },
    );
  }

  const actions = useChatLogActions(shared, reportError, lifecycle);
  const clearUnread = useCallback(() => setUnread(false), []);
  return {
    messages: snapshot.messages,
    timeline: snapshot.timeline,
    submissionMode: snapshot.submissionMode.mode,
    chatActivity,
    steering: snapshot.steering,
    isHost: snapshot.isHost,
    pendingIds,
    actions,
    error,
    reportError,
    connection: connection.connected
      ? "已连接"
      : connection.error
        ? `同步失败：${connection.error.message}`
        : "正在连接…",
    hasMore: snapshot.hasMore,
    loadingHistory,
    ready: snapshot.initialized && chatActivity !== undefined,
    viewReady: snapshot.initialized || Boolean(connection.error),
    unread,
    clearUnread,
    loadOlder,
  };
}

function useChatLogActions(
  shared: ReturnType<typeof roomConnection>,
  reportError: ChatLogActions["reportError"],
  lifecycle: { current: AbortController | null },
): ChatLogActions {
  "use memo";
  return {
    acceptMessage: (message) => shared.chat.acceptMessage(message),
    acceptSteering: (snapshot) => shared.chat.acceptSteering(snapshot),
    confirmSubmissionMode: (mode) => shared.chat.confirmSubmissionMode(mode),
    reportError,
    requestSignal: () => lifecycle.current?.signal,
  };
}

function useChatSnapshot(shared: ReturnType<typeof roomConnection>) {
  const snapshot = useSyncExternalStore(shared.chat.subscribe, shared.chat.getSnapshot);
  const pendingIds = new Set(snapshot.pendingMessageIds);
  return { snapshot, pendingIds };
}
