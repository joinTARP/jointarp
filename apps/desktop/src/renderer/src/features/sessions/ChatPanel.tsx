import type { ChatMessage } from "@jointarp/core/shared/game";
import { HOST_MENTION_ID } from "@jointarp/core/shared/mentions";
import type { GameSession, SessionModule } from "@jointarp/core/shared/session";
import type { Character } from "@jointarp/module/character";
import { documentIdentity } from "@jointarp/module/document-path";
import type { SpeechPart } from "@shared/speech-text";
import { useMutation, useQuery } from "@tanstack/react-query";
import { BookOpen } from "lucide-react";
import {
  useCallback,
  useEffect,
  useEffectEvent,
  useImperativeHandle,
  useRef,
  useState,
  type Ref,
} from "react";
import { createPortal } from "react-dom";

import { Tooltip } from "../../components/ui/tooltip";
import { desktopRpc } from "../../desktop-rpc";
import { speechPlayer, useSpeech } from "../tts/use-speech";
import { CharacterCardDialog } from "./CharacterCardDialog";
import type { ChatTimelineEntry } from "./chat-timeline";
import { ChatComposer } from "./ChatComposer";
import { MessageEntry, waitForChatMarkdown } from "./ChatMessageEntry";
import { ChatMessageList, type ChatMessageListHandle } from "./ChatMessageList";
import { DiceCard } from "./DiceCard";
import { errorMessage, type GameClient } from "./game-client";
import { LaunchCard } from "./LaunchCard";
import { createNpcPortraitResolver } from "./npc-portrait";
import { PlayerRolesContext, type PlayerRole } from "./player-role";
import { ReadyLobby } from "./ReadyLobby";
import { useChatComposer } from "./use-chat-composer";
import { useChatLog } from "./use-chat-log";
import { useComposerFocus } from "./use-composer-focus";
import { usePlayerProfile } from "./use-player-profile";
import { useRoomCompanions } from "./use-room-companions";
import { useRoomNpcDocuments } from "./use-room-visible-documents";

import styles from "./ChatPanel.module.css";
const emptyCharacters: readonly Character[] = [];
const emptyRoles: readonly PlayerRole[] = [];

async function isHostModelReady(roomId: string, signal?: AbortSignal) {
  const settings = await desktopRpc.sessions.ai.get({ roomId }, { signal });
  return Boolean(settings.selection && settings.ready);
}

export interface ChatPanelHandle {
  mention(id: string): void;
}

interface ChatPanelProps {
  actionsRef?: Ref<ChatPanelHandle>;
  /** 进入遮罩已撤下、工具对话框已关闭时接管直接输入。 */
  active: boolean;
  roomId: string;
  session: GameSession;
  characters?: readonly Character[];
  client?: GameClient;
  statusSlot?: HTMLDivElement | null;
  onOpenRoomSettings: () => void;
  showReasoning?: boolean;
  /** 角色已确认且开场已讲完。未完成时不把正式行动发给主持人。 */
  hostReady?: boolean;
  module: SessionModule;
  /** 房间仍停在准备确认，封面页可以先于聊天记录出现。 */
  prelude?: boolean;
  onGateChange?: (open: boolean) => void;
  /** 首屏日志已有结果，父级可以撤下进入遮罩。 */
  onViewReady?: (lobby: boolean) => void;
  onAssistantSettled?: () => void;
  roles?: readonly PlayerRole[];
}

export function ChatPanel(props: ChatPanelProps) {
  // 房间切换时完整重置订阅和草稿；设置弹层不卸载房间。
  return <RoomChat key={props.roomId} {...props} />;
}

function useChatParty(roomId: string, roles: readonly PlayerRole[]) {
  const party = useRoomCompanions(roomId);
  const roleMap = chatPlayerRoles(roles, party.data);
  return { party, roleMap };
}

function chatPlayerRoles(
  roles: readonly PlayerRole[],
  party: ReturnType<typeof useRoomCompanions>["data"],
) {
  const map = new Map(roles.map((role) => [role.playerId, role]));
  for (const seat of party?.seats ?? []) {
    if (!seat.companion) continue;
    const character = party?.characters.find((item) => item.id === seat.companion?.characterId);
    if (!character) continue;
    const current = map.get(seat.id);
    map.set(seat.id, {
      playerId: seat.id,
      characterId: character.id,
      name: character.name,
      image: character.image ?? current?.image,
      path: character.card?.sourcePath,
      avatar: character.avatar,
    });
  }
  return map;
}

function chatMentionTargetIds(
  targets: readonly { id: string }[] | undefined,
  playerId: string | undefined,
  roleMap: ReadonlyMap<string, PlayerRole>,
) {
  if (!targets) return undefined;
  const ids = new Set<string>([HOST_MENTION_ID]);
  if (playerId) ids.add(playerId);
  for (const target of targets) ids.add(target.id);
  for (const id of roleMap.keys()) ids.add(id);
  return ids;
}

function latestPlayerSequence(messages: readonly ChatMessage[]) {
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].kind === "player") return messages[i].sequence;
  }
  return 0;
}

function findReadyCard(messages: readonly ChatMessage[]) {
  for (const message of messages) {
    if (message.kind === "card" && message.card.type === "ready") return message;
  }
  return undefined;
}

function RoomChat({
  actionsRef,
  active,
  roomId,
  session,
  characters = emptyCharacters,
  client = desktopRpc.game,
  statusSlot = null,
  onOpenRoomSettings,
  showReasoning = false,
  hostReady = true,
  module,
  prelude = false,
  onGateChange,
  onViewReady,
  onAssistantSettled,
  roles = emptyRoles,
}: ChatPanelProps) {
  const [openCharacterId, setOpenCharacterId] = useState<string | null>(null);
  const messageList = useRef<ChatMessageListHandle>(null);
  const bottom = useRef(true);
  const speech = useSpeech(roomId);
  const speechPlayerNames = new Set(roles.map((role) => role.name));
  const speechPlayerPaths = new Set(
    roles.flatMap((role) => (role.path ? [documentIdentity(role.path)] : [])),
  );
  const onSpeechMessage = useCallback(
    (id: string, parts: SpeechPart[]) => {
      if (speech.available && speech.settings.data?.automatic)
        for (const part of parts)
          speechPlayer.enqueue({
            owner: roomId,
            key: `${roomId}:${id}:${part.key}`,
            text: part.text,
            speaker: part.speaker,
          });
    },
    [roomId, speech.available, speech.settings.data?.automatic],
  );
  const log = useChatLog({
    client,
    roomId,
    bottom,
    onAssistantSettled,
    onSpeechMessage,
    playerCharacterNames: speechPlayerNames,
    playerCharacterPaths: speechPlayerPaths,
  });
  const {
    messages,
    error,
    reportError,
    connection,
    hasMore,
    loadingHistory,
    ready,
    viewReady,
    unread,
    clearUnread,
    loadOlder,
  } = log;
  const profile = usePlayerProfile(reportError);
  const { player } = profile;
  const playerId = player?.id;
  const { party, roleMap } = useChatParty(roomId, roles);
  const relayActive = Boolean(
    party.data?.members.find((member) => member.id === player?.id)?.relay,
  );
  const reclaim = useMutation({
    mutationFn: () => desktopRpc.sessions.companion.reclaim({ roomId }),
    onSuccess: () => party.refetch(),
  });
  const openCharacter =
    characters.find((item) => item.id === openCharacterId) ??
    party.data?.characters.find((item) => item.id === openCharacterId)?.card;
  const npcViews = useRoomNpcDocuments(roomId, messages, session.documents, speechPlayerNames);
  const narrativePlayerNames = new Set(Array.from(roleMap.values(), (role) => role.name));
  const narrativePlayerPaths = new Set(
    Array.from(roleMap.values()).flatMap((role) =>
      role.path ? [documentIdentity(role.path)] : [],
    ),
  );
  const resolveNpcPortrait = createNpcPortraitResolver(npcViews);
  const timeline = log.timeline;
  const onBottomChange = useCallback(
    (atBottom: boolean) => {
      bottom.current = atBottom;
      if (atBottom) clearUnread();
    },
    [clearUnread],
  );
  const lastPlayerSequence = latestPlayerSequence(messages);
  const readyCard = findReadyCard(messages);
  const mentionTargets = useQuery({
    queryKey: [
      "chat-mention-targets",
      roomId,
      party.dataUpdatedAt,
      lastPlayerSequence,
      readyCard?.revision ?? 0,
      playerId,
      player?.nickname,
    ],
    queryFn: ({ signal }) => client.chat.mentionTargets({ roomId }, { signal }),
    enabled: ready && Boolean(player),
    // 此键含当前身份版本；旧版本无需按普通查询缓存保留半小时。
    gcTime: 0,
  });
  const mentions = (mentionTargets.data ?? [])
    .filter((target) => target.id !== playerId)
    .map((target) => ({ ...target, name: target.label }));
  const mentionTargetIds = chatMentionTargetIds(mentionTargets.data, playerId, roleMap);
  const onBottomInsetChange = useCallback((height: number) => {
    messageList.current?.setBottomInset(height);
  }, []);

  const announcedView = useRef(false);
  const notifyGateChange = useEffectEvent((open: boolean) => onGateChange?.(open));
  const notifyViewReady = useEffectEvent((lobby: boolean) => onViewReady?.(lobby));
  const composer = useChatComposer({
    roomId,
    client,
    isHostModelReady,
    player,
    ready,
    hostReady,
    relayActive,
    mentions,
    log,
    onOpenRoomSettings,
    onSent: () => {
      bottom.current = true;
      clearUnread();
      messageList.current?.scrollToBottom();
    },
  });
  const retry = useMutation({
    mutationFn: ({ messageId }: { messageId: string }) =>
      client.chat.retry({ roomId, messageId, clientRequestId: crypto.randomUUID() }),
    onSuccess: (message) => log.actions.acceptMessage(message),
    onError: (reason) => log.reportError(`重试失败：${errorMessage(reason)}`),
  });
  const retryMutate = retry.mutate;
  const handleRetry = useCallback(
    (messageId: string) => {
      retryMutate({ messageId });
    },
    [retryMutate],
  );
  const { convertToChat } = composer;
  const handleConvertToChat = useCallback(
    (id: string) => {
      void convertToChat(id);
    },
    [convertToChat],
  );
  const handleLoadOlder = useCallback(() => {
    void loadOlder();
  }, [loadOlder]);
  const retryingMessageId = retry.isPending ? retry.variables?.messageId : undefined;
  const retryDisabled = retry.isPending || Boolean(log.chatActivity?.running);
  const emptyState = !messages.length ? (
    <div className="flex min-h-72 flex-col items-center justify-center py-16 text-center">
      <BookOpen className="text-ring mx-auto mb-5 size-8" strokeWidth={1.3} />
      <h3 className="text-xl font-semibold">{ready ? "开始这场冒险" : "正在加载消息"}</h3>
      <p className="text-muted-foreground mt-3 text-sm">
        {ready ? "发条消息，和主持人一起开始故事。" : "正在同步这段冒险的记录…"}
      </p>
    </div>
  ) : null;
  const { chatStatus, quickMention, convertingMessageId } = composer;
  const renderMessage = ({ message, key, grouped, detailsMessage }: ChatTimelineEntry) => {
    if (message.kind === "card")
      return (
        <LaunchCard
          message={message}
          roomId={roomId}
          isHost={log.isHost}
          onOpenCharacterCard={setOpenCharacterId}
        />
      );
    if (message.kind === "dice")
      return <DiceCard message={message} player={player} client={client} />;
    return (
      <MessageEntry
        playerCharacterNames={narrativePlayerNames}
        playerCharacterPaths={narrativePlayerPaths}
        currentPlayerId={player?.id}
        speechOwner={roomId}
        speechId={`${roomId}:${key}`}
        speechEnabled={speech.available}
        message={message}
        hostName={session.module.hostName}
        hostAvatar={session.module.hostAvatar}
        resolveNpcPortrait={resolveNpcPortrait}
        grouped={grouped}
        onOpenCharacterCard={setOpenCharacterId}
        onQuickMention={quickMention}
        mentionTargetIds={mentionTargetIds}
        onConvertToChat={handleConvertToChat}
        convertingMessageId={convertingMessageId}
        isHost={log.isHost}
        onRetry={handleRetry}
        retryingMessageId={retryingMessageId}
        retryDisabled={retryDisabled}
        detailsMessage={showReasoning ? detailsMessage : undefined}
      />
    );
  };
  useImperativeHandle(actionsRef, () => ({ mention: quickMention }), [quickMention]);
  const storyStarted = messages.some(
    (message) =>
      message.kind === "scripted" || (message.kind === "card" && message.card.type !== "ready"),
  );
  const showLobby = !storyStarted && (readyCard !== undefined || (prelude && !ready));
  const [markdownReady, setMarkdownReady] = useState(false);
  useEffect(() => {
    let active = true;
    void waitForChatMarkdown().then(() => {
      if (active) setMarkdownReady(true);
    });
    return () => {
      active = false;
    };
  }, []);
  const needMarkdown = !showLobby && messages.length > 0;
  const contentReady = viewReady && (!needMarkdown || markdownReady);
  useComposerFocus(
    composer.mentionField,
    active && contentReady && !showLobby,
    composer.toggleChatOnly,
  );
  useEffect(() => {
    notifyGateChange(showLobby);
    if (contentReady && !announcedView.current) {
      announcedView.current = true;
      notifyViewReady(showLobby);
    }
    return () => notifyGateChange(false);
  }, [showLobby, contentReady]);

  return (
    <PlayerRolesContext.Provider value={roleMap}>
      {statusSlot
        ? createPortal(
            <Tooltip content={chatStatus || undefined} overflowOnly>
              <p
                role="status"
                aria-atomic="true"
                className="text-muted-foreground flex min-w-0 items-center gap-2 text-[11px] leading-4"
              >
                {chatStatus ? (
                  <span aria-hidden="true" className={`${styles.typingDots} shrink-0`}>
                    <span className={styles.typingDot} />
                    <span className={styles.typingDot} />
                    <span className={styles.typingDot} />
                  </span>
                ) : null}
                <span data-overflow-text className="truncate">
                  {chatStatus}
                </span>
              </p>
            </Tooltip>,
            statusSlot,
          )
        : null}
      <section className="flex min-h-0 flex-1 flex-col" aria-label="冒险聊天">
        {connection !== "已连接" && connection !== "正在连接…" ? (
          <p
            role="status"
            className="text-muted-foreground mx-auto w-full max-w-[840px] shrink-0 px-5 py-2 text-xs sm:px-7"
          >
            {connection}
          </p>
        ) : null}
        {showLobby ? (
          <>
            <ReadyLobby module={module} message={readyCard} roomId={roomId} playerId={player?.id} />
          </>
        ) : (
          <div className="relative flex min-h-0 min-w-0 flex-1 flex-col">
            <ChatMessageList
              ref={messageList}
              entries={timeline}
              hasMore={hasMore}
              loadingHistory={loadingHistory}
              onLoadOlder={handleLoadOlder}
              onBottomChange={onBottomChange}
              unread={unread}
              emptyState={emptyState}
              renderMessage={renderMessage}
            />
            <ChatComposer
              roomId={roomId}
              composer={composer}
              error={error}
              profile={profile}
              speech={speech}
              mentions={mentions}
              onBottomInsetChange={onBottomInsetChange}
              relay={
                relayActive
                  ? {
                      pending: reclaim.isPending,
                      error: reclaim.error?.message,
                      reclaim: () => reclaim.mutate(),
                    }
                  : undefined
              }
            />
          </div>
        )}
        <CharacterCardDialog
          character={openCharacter}
          session={session}
          open={Boolean(openCharacterId)}
          onOpenChange={(open) => {
            if (!open) setOpenCharacterId(null);
          }}
        />
      </section>
    </PlayerRolesContext.Provider>
  );
}
