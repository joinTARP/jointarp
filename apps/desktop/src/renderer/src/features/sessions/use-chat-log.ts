import type {
  AgentRun,
  ChatMessage,
  SteeringSnapshot,
  SubmissionModeSnapshot,
} from "@jointarp/core/shared/game";
import { AutomaticSpeechTracker, type SpeechPart } from "@shared/speech-text";
import { useQuery } from "@tanstack/react-query";
import {
  useCallback,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";

import { desktopOrpc } from "../../desktop-rpc";
import { withCleanup } from "../../with-cleanup";
import { marksChatUnread } from "./chat-timeline";
import { errorMessage, type GameClient } from "./game-client";
import { localRoomModuleLoader } from "./local-room-module";
import { roomConnection } from "./room-connection";

export interface ChatLogActions {
  acceptMessage(message: ChatMessage): void;
  acceptRun(run: AgentRun): void;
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
  playerCharacterPaths?: ReadonlySet<string>;
}

/** 订阅权威聊天快照，仅保留分页反馈、未读和朗读等视图状态。 */
export function useChatLog({
  client,
  roomId,
  bottom,
  onAssistantSettled,
  onSpeechMessage,
  playerCharacterPaths,
}: ChatLogOptions) {
  const shared = roomConnection(client, roomId, localRoomModuleLoader);
  const { data: config } = useQuery(desktopOrpc.config.get.queryOptions());
  const streamingOutput = config?.streamingOutput ?? false;
  useLayoutEffect(() => {
    shared.chat.setStreamingOutput(streamingOutput);
  }, [shared, streamingOutput]);
  const chatSnapshot = useChatSnapshot(shared);
  const connection = useSyncExternalStore(shared.subscribe, shared.getConnectionSnapshot);
  const chatActivity = useSyncExternalStore(shared.subscribe, shared.getChatActivitySnapshot);
  const [error, reportError] = useState("");
  const [loadingHistory, setLoadingHistory] = useState(false);
  const [unread, setUnread] = useState(false);
  const lifecycle = useRef<AbortController | null>(null);
  const historyLock = useRef(false);
  const handleMessage = useEffectEvent((tracker: AutomaticSpeechTracker, message: ChatMessage) => {
    const spoken = tracker.takeParts(message, playerCharacterPaths);
    if (spoken) onSpeechMessage?.(message.id, spoken);
  });
  const handleRun = useEffectEvent((run: AgentRun) => {
    if (run.status !== "running") onAssistantSettled?.();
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
      if (!bottom.current && marksChatUnread(event)) setUnread(true);
      if (event.type === "message") handleMessage(speechTracker, event.message);
      else if (event.type === "run") handleRun(event.run);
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
    messages: chatSnapshot.messages,
    runs: chatSnapshot.runs,
    streams: chatSnapshot.streams,
    timeline: chatSnapshot.timeline,
    submissionMode: chatSnapshot.submissionMode,
    chatActivity,
    steering: chatSnapshot.steering,
    isHost: chatSnapshot.isHost,
    pendingIds: chatSnapshot.pendingIds,
    actions,
    error,
    reportError,
    connection: connection.connected
      ? "已连接"
      : connection.error
        ? `同步失败：${connection.error.message}`
        : "正在连接…",
    hasMore: chatSnapshot.hasMore,
    loadingHistory,
    ready: chatSnapshot.initialized && chatActivity !== undefined,
    viewReady: chatSnapshot.initialized || Boolean(connection.error),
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
    acceptRun: (run) => shared.chat.acceptRun(run),
    acceptSteering: (snapshot) => shared.chat.acceptSteering(snapshot),
    confirmSubmissionMode: (mode) => shared.chat.confirmSubmissionMode(mode),
    reportError,
    requestSignal: () => lifecycle.current?.signal,
  };
}

function useChatSnapshot(shared: ReturnType<typeof roomConnection>) {
  const messages = useSyncExternalStore(shared.chat.subscribe, shared.chat.getMessagesSnapshot);
  const runs = useSyncExternalStore(shared.chat.subscribe, shared.chat.getRunsSnapshot);
  const streams = useSyncExternalStore(shared.chat.subscribe, shared.chat.getStreamsSnapshot);
  const timeline = useSyncExternalStore(shared.chat.subscribe, shared.chat.getTimelineSnapshot);
  const pendingMessageIds = useSyncExternalStore(
    shared.chat.subscribe,
    shared.chat.getPendingIdsSnapshot,
  );
  const submissionMode = useSyncExternalStore(
    shared.chat.subscribe,
    () => shared.chat.getSnapshot().submissionMode.mode,
  );
  const hasMore = useSyncExternalStore(
    shared.chat.subscribe,
    () => shared.chat.getSnapshot().hasMore,
  );
  const initialized = useSyncExternalStore(
    shared.chat.subscribe,
    () => shared.chat.getSnapshot().initialized,
  );
  const steering = useSyncExternalStore(
    shared.chat.subscribe,
    () => shared.chat.getSnapshot().steering,
  );
  const isHost = useSyncExternalStore(
    shared.chat.subscribe,
    () => shared.chat.getSnapshot().isHost,
  );
  const pendingIds = new Set(pendingMessageIds);
  return {
    messages,
    runs,
    streams,
    timeline,
    pendingIds,
    submissionMode,
    hasMore,
    initialized,
    steering,
    isHost,
  };
}
