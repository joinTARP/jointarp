import {
  chatText,
  companionSegments,
  visibleAgentMessages,
} from "@jointarp/core/shared/agent-message";
import {
  classifyCompanionSegments,
  companionPlainText,
  parseCompanionPerformance,
} from "@jointarp/core/shared/companion";
import type { ChatMessage } from "@jointarp/core/shared/game";
import { parseMentionRefs } from "@jointarp/core/shared/mentions";
import { parseNarrative, type NarrativeSegment } from "@jointarp/core/shared/narrative";
import { documentIdentity } from "@jointarp/module/document-path";
import { Flag, RotateCw } from "lucide-react";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import {
  createContext,
  createElement,
  lazy,
  memo,
  Suspense,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ComponentProps,
} from "react";
import type { Components, ExtraProps } from "react-markdown";

import { Button } from "../../components/ui/button";
import { Tooltip } from "../../components/ui/tooltip";
import { MovementCard } from "../maps/MovementCard";
import { useDocumentImage, useDocumentPortrait } from "../modules/document-image";
import { documentReferencePath } from "../modules/document-preview";
import {
  DocumentReference,
  documentMarkdownComponents,
  useDocumentReferenceDocument,
} from "../modules/DocumentReferences";
import { ReadAloudButton } from "../tts/SpeechControls";
import { AgentDetails } from "./AgentDetails";
import { CharacterAvatarMenu } from "./CharacterAvatarMenu";
import { HostAvatar } from "./HostAvatar";
import type { NpcPortraitResolver } from "./npc-portrait";
import { playerLabel, PlayerRolesContext } from "./player-role";
import { useFrameText } from "./use-frame-text";

import styles from "./ChatPanel.module.css";

// 进入聊天模块即预加载，在等待首屏与首字期间准备好渲染器。
let markdownModule: Promise<typeof import("./ChatMarkdown")> | undefined;

function loadChatMarkdown() {
  markdownModule ??= import("./ChatMarkdown").catch((error: unknown) => {
    markdownModule = undefined;
    throw error;
  });
  return markdownModule;
}

void loadChatMarkdown().catch(() => {});

/** 首屏撤下进入遮罩前等待聊天 Markdown 渲染器就绪，避免历史消息先出纯文本再重排跳动。 */
export function waitForChatMarkdown(): Promise<void> {
  return loadChatMarkdown().then(
    () => undefined,
    () => undefined,
  );
}

const Markdown = lazy(() =>
  loadChatMarkdown().then((module) => ({ default: module.ChatMarkdown })),
);
const MentionNavigation = createContext<((id: string) => void) | null>(null);

function NarrativeLink(props: ComponentProps<"a"> & ExtraProps) {
  const openMention = useContext(MentionNavigation);
  const path = props.href ? documentReferencePath(props.href) : undefined;
  const document = useDocumentReferenceDocument(path);
  const wiki = props.node?.properties?.["data-document-reference"] === "wiki";
  if (props.href?.startsWith("#mention/"))
    return (
      <button
        type="button"
        className="text-primary rounded-sm font-medium hover:underline"
        onClick={() => openMention?.(props.href!.slice(9))}
      >
        {props.children}
      </button>
    );
  if (path && (wiki || document))
    return (
      <DocumentReference key={path} value={path} referenceStyle="link" preserveText>
        {wiki ? undefined : props.children}
      </DocumentReference>
    );
  const Link = documentMarkdownComponents.a;
  return typeof Link === "function" ? (
    createElement(Link, props)
  ) : (
    <a href={props.href}>{props.children}</a>
  );
}

// 渲染组件类型保持稳定；导航回调变化通过 Context 更新，不重建链接及其资料预览。
const narrativeMarkdownComponents: Components = {
  ...documentMarkdownComponents,
  a: NarrativeLink,
};

const CompanionLines = memo(function CompanionLines({
  text,
  streaming,
}: {
  text: string;
  streaming: boolean;
}) {
  const parts = parseCompanionPerformance(text);
  if (!parts.some((part) => part.kind === "action"))
    return <NarrativeText text={text} streaming={streaming} />;
  return parts.map((part, index) => {
    const active = streaming && index === parts.length - 1;
    return part.kind === "action" ? (
      <div key={index} className="text-muted-foreground">
        <NarrativeText text={part.text} streaming={active} />
      </div>
    ) : (
      <NarrativeText key={index} text={part.text} streaming={active} />
    );
  });
});

const NarrativeText = memo(function NarrativeText({
  text,
  streaming = false,
}: {
  text: string;
  streaming?: boolean;
}) {
  // 点名链接的目标只用于导航，流式中断也先收束链接，避免把地址显示成正文。
  const markdown = text.replace(/(\[((?:\\.|[^\]\\])*)\]\(#mention\/[^)\s]*)$/u, "$1)");
  const fallback = markdown.replace(/\[((?:\\.|[^\]\\])*)\]\(#mention\/[^)]*\)/gu, "$1");
  return (
    <Suspense
      fallback={
        <div className="space-y-3">
          <p className="whitespace-pre-wrap">{fallback}</p>
        </div>
      }
    >
      <Markdown components={narrativeMarkdownComponents} streaming={streaming}>
        {markdown}
      </Markdown>
    </Suspense>
  );
});

const statusLabels = {
  queued: "等待响应…",
  running: "正在续写…",
  complete: "",
  cancelled: "已停止",
  failed: "生成失败",
  interrupted: "生成已中断",
};

const hostWaitingLines = [
  "主持人正在假装一切尽在掌握…",
  "有个 NPC 临时决定给自己加戏…",
  "骰子滚到了桌子底下，稍等…",
  "正在劝反派别把计划全说出来…",
  "主持人翻开了那本「绝对没准备」的笔记…",
  "门后是什么？主持人也在紧张地翻页…",
  "正在给这次行动找一个体面的后果…",
  "某位路人正在争取成为重要角色…",
  "主持人正在确认你的队友有没有闯祸…",
  "剧情拐了个弯，主持人正在追它…",
] as const;

const waitingLineEase = [0.22, 1, 0.36, 1] as const;

function WaitingLine({ host }: { host: boolean }) {
  const reducedMotion = Boolean(useReducedMotion());
  const [lineIndex, setLineIndex] = useState(() =>
    Math.floor(Math.random() * hostWaitingLines.length),
  );

  useEffect(() => {
    if (!host) return;
    const timer = window.setInterval(() => {
      setLineIndex(
        (current) =>
          (current + 1 + Math.floor(Math.random() * (hostWaitingLines.length - 1))) %
          hostWaitingLines.length,
      );
    }, 7000);
    return () => window.clearInterval(timer);
  }, [host]);

  return (
    <div
      role="status"
      aria-label={host ? "主持人正在回应" : "正在思考"}
      className="flex min-h-7 items-center gap-2.5"
    >
      <span
        aria-hidden="true"
        className={`${styles.thinkingDot} size-2 shrink-0 rounded-full bg-current`}
      />
      <AnimatePresence mode="wait" initial={false}>
        <motion.span
          key={host ? lineIndex : "companion"}
          aria-hidden="true"
          initial={reducedMotion ? false : { opacity: 0, y: 4 }}
          animate={{ opacity: 1, y: 0 }}
          exit={reducedMotion ? { opacity: 0 } : { opacity: 0, y: -4 }}
          transition={{ duration: reducedMotion ? 0 : 0.22, ease: waitingLineEase }}
          className="text-muted-foreground inline-block text-sm"
        >
          {host ? hostWaitingLines[lineIndex] : "正在思考…"}
        </motion.span>
      </AnimatePresence>
    </div>
  );
}

interface MessageEntryProps {
  currentPlayerId?: string;
  speechOwner: string;
  speechId: string;
  speechEnabled: boolean;
  message: Exclude<ChatMessage, { kind: "dice" }>;
  grouped: boolean;
  onOpenCharacterCard: (characterId: string) => void;
  onQuickMention: (id: string) => void;
  mentionTargetIds?: ReadonlySet<string>;
  onConvertToChat?: (id: string) => void;
  convertingMessageId?: string | null;
  isHost?: boolean;
  onRetry?: (id: string) => void;
  retryingMessageId?: string;
  retryDisabled?: boolean;
  detailsMessage?: ChatMessage;
  hostName?: string;
  hostAvatar?: string;
  resolveNpcPortrait: NpcPortraitResolver;
}

export const MessageEntry = memo(function MessageEntry(props: MessageEntryProps) {
  const { message } = props;
  const roles = useContext(PlayerRolesContext);
  const playerCharacterNames = useMemo(
    () => new Set(Array.from(roles.values(), (role) => role.name)),
    [roles],
  );
  const playerCharacterPaths = useMemo(
    () =>
      new Set(
        [...roles.values()].flatMap((role) => (role.path ? [documentIdentity(role.path)] : [])),
      ),
    [roles],
  );
  const segments = useMemo(() => {
    if (message.kind !== "assistant" || message.companionId) return [];
    if (message.internal && message.status === "running") return [];
    const sources = visibleAgentMessages(message).map((item) =>
      item.content
        .filter((part) => part.type === "text")
        .map((part) => part.text)
        .join(""),
    );
    return sources.flatMap((text, index) =>
      parseNarrative(text, playerCharacterNames, playerCharacterPaths).map((segment) => ({
        ...segment,
        renderKey: `${index}:${segment.key}`,
      })),
    );
  }, [message, playerCharacterNames, playerCharacterPaths]);
  if (message.kind !== "assistant") return <MessageSegment {...props} />;
  if (message.companionId) {
    // 队友已结束时由后端落盘字段权威渲染；包成单元素数组以复用流式态 key="chat"，避免结束瞬间卸载重建。
    if (message.status !== "running") return [<MessageSegment {...props} key="chat" />];
    const classified = classifyCompanionSegments(
      companionSegments(visibleAgentMessages(message)),
      (segment) => {
        const refs = parseMentionRefs(companionPlainText(segment.text));
        if (props.mentionTargetIds) return refs.some((ref) => props.mentionTargetIds!.has(ref.id));
        return refs.length > 0;
      },
    );
    const chatBody = classified.chatSegments
      .map((segment) => segment.text)
      .filter((text) => text.trim())
      .join("\n\n");
    const actionBody = classified.actionSegment?.text.trim()
      ? classified.actionSegment.text
      : undefined;
    if (!chatBody && !actionBody)
      return [
        <MessageSegment {...props} key="chat" chatOnlyOverride={undefined} textOverride="" />,
      ];
    if (chatBody && actionBody)
      return [
        <MessageSegment
          {...props}
          key="chat"
          speechId={`${props.speechId}:chat`}
          settled
          chatOnlyOverride
          textOverride={chatBody}
          detailsMessage={props.detailsMessage}
        />,
        <MessageSegment
          {...props}
          key="action"
          speechId={`${props.speechId}:action`}
          chatOnlyOverride={false}
          grouped={false}
          textOverride={actionBody}
          detailsMessage={undefined}
        />,
      ];
    if (actionBody)
      return [
        <MessageSegment
          {...props}
          key="chat"
          speechId={`${props.speechId}:action`}
          chatOnlyOverride={false}
          textOverride={actionBody}
        />,
      ];
    return [
      <MessageSegment
        {...props}
        key="chat"
        speechId={`${props.speechId}:chat`}
        chatOnlyOverride
        textOverride={chatBody}
      />,
    ];
  }
  // 开场初始化复用普通主持消息的等待与运行状态，不把内部回复当作剧情展示。
  if (message.internal && message.status === "running")
    return <MessageSegment {...props} textOverride="" />;
  // 首字沿用等待行的实例，避免头像与正文卸载重建、丢失流式缓冲。
  if (!segments.length) return [<MessageSegment key="0:0" {...props} textOverride="" />];
  return segments.map((segment, index) => (
    <MessageSegment
      {...props}
      key={segment.renderKey}
      speechId={`${props.speechId}:${segment.renderKey}`}
      settled={index < segments.length - 1}
      speaker={segment}
      textOverride={segment.text}
      detailsMessage={index === 0 ? props.detailsMessage : undefined}
    />
  ));
});

const MessageSegment = memo(function MessageSegment({
  currentPlayerId,
  message,
  grouped,
  onOpenCharacterCard,
  onQuickMention,
  onConvertToChat,
  convertingMessageId,
  detailsMessage,
  speaker,
  textOverride,
  settled = false,
  chatOnlyOverride,
  hostName,
  hostAvatar,
  resolveNpcPortrait,
  speechOwner,
  speechId,
  speechEnabled,
  isHost,
  onRetry,
  retryingMessageId,
  retryDisabled,
}: MessageEntryProps & {
  speaker?: NarrativeSegment;
  textOverride?: string;
  settled?: boolean;
  chatOnlyOverride?: boolean;
}) {
  const companionMessage =
    message.kind === "assistant" && message.companionId ? message : undefined;
  const effectiveStatus = settled ? "complete" : message.status;
  const effectiveChatOnly =
    chatOnlyOverride !== undefined ? chatOnlyOverride : companionMessage?.chatOnly;
  const speechSource = textOverride ?? chatText(message);
  const live =
    (message.kind === "assistant" || message.kind === "scripted") && effectiveStatus === "running";
  const buffered = useFrameText(speechSource, live, !live && effectiveStatus !== "complete");
  const revealing = buffered !== speechSource;
  const text = buffered;
  const npc = speaker?.kind === "npc";
  const scriptedNpc = message.kind === "scripted" && Boolean(message.speakerPath);
  const scriptedHost = message.kind === "scripted" && !scriptedNpc;
  const companion = Boolean(companionMessage);
  const retryable =
    isHost &&
    message.kind === "assistant" &&
    !message.companionId &&
    message.retryable === true &&
    Boolean(message.inputBatch) &&
    ["failed", "interrupted"].includes(effectiveStatus) &&
    Boolean(onRetry);
  const host = (message.kind === "assistant" && !npc && !companion) || scriptedHost;
  const roles = useContext(PlayerRolesContext);
  const speakerId =
    message.kind === "assistant" && message.companionId ? message.companionId : message.senderId;
  const role = host ? undefined : roles.get(speakerId);
  const characterId = message.kind === "player" || companion ? role?.characterId : undefined;
  const npcPath = npc ? speaker.path : scriptedNpc ? message.speakerPath : undefined;
  const npcPortrait = npcPath ? resolveNpcPortrait(npcPath) : undefined;
  const portrait = npcPath ? npcPortrait : role;
  const name =
    npc || scriptedNpc
      ? (npc ? speaker.name : message.nickname === "NPC" ? "" : message.nickname) ||
        npcPortrait?.title ||
        "NPC"
      : (speaker?.name ??
        (companion
          ? message.nickname
          : host || message.kind === "assistant"
            ? (hostName ?? "主持人")
            : playerLabel(message.nickname, role)));
  const time = new Date(message.createdAt).toLocaleTimeString("zh-CN", {
    hour: "2-digit",
    minute: "2-digit",
  });
  const openMention = useMemo(
    () => (id: string) => {
      const selected = roles.get(id);
      if (selected?.characterId) onOpenCharacterCard(selected.characterId);
      else onQuickMention(id);
    },
    [roles, onOpenCharacterCard, onQuickMention],
  );
  const avatar = (
    <MessagePortrait
      host={host}
      active={live}
      assistant={message.kind === "assistant"}
      name={name}
      image={portrait?.image}
      path={portrait?.path}
      avatar={portrait?.avatar}
      hostAvatar={host ? hostAvatar : undefined}
      roomId={speechOwner}
    />
  );
  return (
    <MentionNavigation.Provider value={openMention}>
      <article
        className={`group/message ${styles.messageArticle} relative grid grid-cols-[36px_minmax(0,1fr)] gap-x-3 px-4 py-1 sm:grid-cols-[40px_minmax(0,1fr)] sm:gap-x-4 sm:px-6 ${grouped ? "" : "mt-4"} ${message.pendingAgent ? styles.pendingMessage : ""}`}
        aria-label={`${name}，${time}`}
        data-speaker-id={npc ? undefined : message.senderId}
      >
        {!live && !revealing && !(message.kind === "assistant" && message.internal) ? (
          <div className="absolute top-0 right-4 z-10 sm:right-6">
            <ReadAloudButton
              owner={speechOwner}
              id={speechId}
              text={speechSource}
              enabled={speechEnabled}
              speaker={
                message.kind === "assistant"
                  ? message.companionId
                    ? { roomId: message.roomId, kind: "companion", id: message.companionId }
                    : {
                        roomId: message.roomId,
                        kind: npc ? "npc" : "host",
                        id: npc ? speaker!.path! : "",
                      }
                  : message.kind === "scripted"
                    ? {
                        roomId: message.roomId,
                        kind: message.speakerPath ? "npc" : "host",
                        id: message.speakerPath ?? "",
                      }
                    : undefined
              }
            />
          </div>
        ) : null}
        {grouped ? (
          <time
            dateTime={message.createdAt}
            className="text-muted-foreground pt-1.5 text-center text-[10px] tabular-nums opacity-0 transition-opacity duration-150 ease-out group-focus-within/message:opacity-100 group-hover/message:opacity-100 motion-reduce:transition-none"
          >
            {time}
          </time>
        ) : (
          <div className="mt-0.5">
            {characterId ? (
              <CharacterAvatarMenu
                name={role?.name ?? name}
                onMention={
                  (companion || message.kind === "player") &&
                  role &&
                  currentPlayerId &&
                  speakerId !== currentPlayerId
                    ? () => onQuickMention(speakerId)
                    : undefined
                }
                onOpenCard={() => onOpenCharacterCard(characterId)}
                className="rounded-full outline-none"
              >
                {avatar}
              </CharacterAvatarMenu>
            ) : (npc || scriptedNpc) && portrait?.path ? (
              <div className="rounded-full">
                <DocumentReference value={portrait.path} variant="card">
                  <span className="sr-only">查看{name}的文档</span>
                  {avatar}
                </DocumentReference>
              </div>
            ) : (
              avatar
            )}
          </div>
        )}
        <div className="min-w-0">
          {!grouped ? (
            <div className="mb-0.5 flex min-h-6 flex-wrap items-center gap-x-2 gap-y-1">
              <span className="text-foreground text-sm font-semibold">{name}</span>
              {message.kind === "player" && currentPlayerId && speakerId === currentPlayerId ? (
                <span className="rounded bg-blue-100 px-1 py-px text-[10px] leading-3 font-semibold text-blue-700 dark:bg-blue-400/20 dark:text-blue-300">
                  你
                </span>
              ) : null}
              {scriptedNpc || npc ? (
                <span className="bg-muted text-muted-foreground rounded px-1 py-px text-[9px] leading-3 font-medium">
                  NPC
                </span>
              ) : null}
              {message.pendingAgent ? (
                <span
                  className={`${styles.badgeEnter} rounded-md border border-amber-500/40 bg-amber-500/10 px-1.5 py-0.5 text-[10px] leading-3 font-medium text-amber-700 dark:text-amber-300`}
                >
                  待提交给主持人
                </span>
              ) : null}
              {(message.kind === "player" && !message.chatOnly) || effectiveChatOnly === false ? (
                <Tooltip content="行动 · 交给主持裁定">
                  <span
                    role="img"
                    aria-label="行动"
                    tabIndex={0}
                    className="inline-flex size-4 shrink-0 items-center justify-center rounded-sm text-blue-600 outline-none focus-visible:ring-1 focus-visible:ring-current dark:text-blue-400"
                  >
                    <Flag aria-hidden="true" className="size-3 fill-current" />
                  </span>
                </Tooltip>
              ) : null}
              {message.kind === "player" &&
              message.senderId === currentPlayerId &&
              message.pendingAgent &&
              onConvertToChat ? (
                <Button
                  type="button"
                  size="xs"
                  variant="ghost"
                  className="text-muted-foreground"
                  tooltip="撤回这条待提交行动，正文保留为聊天"
                  disabled={Boolean(convertingMessageId)}
                  onClick={() => onConvertToChat(message.id)}
                >
                  {convertingMessageId === message.id ? "正在修改…" : "改为聊天"}
                </Button>
              ) : null}
              <time
                className="text-muted-foreground ml-1 text-[11px] opacity-0 transition-opacity duration-150 ease-out group-focus-within/message:opacity-100 group-hover/message:opacity-100 motion-reduce:transition-none"
                dateTime={message.createdAt}
              >
                {time}
              </time>
            </div>
          ) : null}
          {detailsMessage ? (
            <AgentDetails key={detailsMessage.id} message={detailsMessage} />
          ) : null}
          {message.kind === "assistant" || message.kind === "scripted" ? (
            <div
              aria-busy={live}
              className="[&_a]:text-ring [&_pre]:bg-muted text-foreground [&_blockquote]:border-border [&_blockquote]:bg-muted [&_strong]:text-foreground min-h-7 space-y-3 text-[15px] leading-7 break-words [&_a]:underline [&_blockquote]:rounded-r-md [&_blockquote]:border-l-2 [&_blockquote]:px-4 [&_blockquote]:py-1 [&_h1]:text-2xl [&_h1]:font-semibold [&_h2]:text-xl [&_h2]:font-semibold [&_h3]:font-semibold [&_img]:max-h-96 [&_img]:rounded-xl [&_li]:ml-5 [&_ol]:list-decimal [&_p]:my-2 [&_p:first-child]:mt-0 [&_p:last-child]:mb-0 [&_pre]:overflow-auto [&_pre]:rounded-lg [&_pre]:p-3 [&_strong]:font-semibold [&_ul]:list-disc"
            >
              {effectiveStatus === "queued" ? (
                <p className="text-muted-foreground">等待响应…</p>
              ) : (live || revealing) && !text.trim() ? (
                <WaitingLine host={host} />
              ) : companion ? (
                text.trim() ? (
                  <CompanionLines text={text} streaming={live || revealing} />
                ) : null
              ) : (
                <NarrativeText text={text || "本次未生成内容。"} streaming={live || revealing} />
              )}
            </div>
          ) : message.kind === "player" ? (
            <>
              {message.text ? (
                <div className="text-foreground text-[15px] leading-7 break-words [&_p]:whitespace-pre-wrap">
                  <NarrativeText text={message.text} />
                </div>
              ) : null}
              {message.movement ? (
                <MovementCard
                  roomId={message.roomId}
                  messageId={message.id}
                  sequence={message.sequence}
                  intent={message.movement}
                  submitted={!message.chatOnly}
                />
              ) : null}
            </>
          ) : null}
          {effectiveStatus !== "complete" && effectiveStatus !== "queued" && !live ? (
            <div
              role="status"
              className="text-muted-foreground mt-1 flex flex-wrap items-center gap-2 text-xs"
            >
              <span>{message.error || statusLabels[effectiveStatus]}</span>
              {retryable ? (
                <Button
                  type="button"
                  size="xs"
                  variant="ghost"
                  className="h-6 px-1.5"
                  disabled={Boolean(retryDisabled || retryingMessageId)}
                  onClick={() => onRetry!(message.id)}
                >
                  <RotateCw className="size-3" />
                  {retryingMessageId === message.id ? "正在重试…" : "重试生成"}
                </Button>
              ) : null}
            </div>
          ) : null}
        </div>
      </article>
    </MentionNavigation.Provider>
  );
});

const MessagePortrait = memo(function MessagePortrait({
  roomId,
  host,
  assistant,
  name,
  image,
  path,
  avatar,
  hostAvatar,
  active,
}: {
  active: boolean;
  host: boolean;
  assistant: boolean;
  name: string;
  image?: string;
  path?: string | null;
  avatar?: string;
  hostAvatar?: string;
  roomId: string;
}) {
  const portrait = useDocumentPortrait(path, avatar, image);
  const hostSrc = useDocumentImage("", hostAvatar, `room-module:${roomId}`);
  const [failedHostSrc, setFailedHostSrc] = useState<string>();
  const resolvedHostSrc = hostSrc && hostSrc !== failedHostSrc ? hostSrc : undefined;
  const defaultHost = host && !resolvedHostSrc;
  return (
    <span
      className={`flex size-9 items-center justify-center sm:size-10 ${defaultHost ? "" : `overflow-hidden rounded-full ${host || assistant ? "bg-secondary text-secondary-foreground" : "bg-muted text-muted-foreground"}`}`}
    >
      {defaultHost ? (
        <HostAvatar active={active} />
      ) : host ? (
        <img
          src={resolvedHostSrc}
          onError={() => setFailedHostSrc(hostSrc)}
          alt=""
          draggable={false}
          className="size-full object-cover"
        />
      ) : portrait.src ? (
        <img {...portrait} alt="" draggable={false} className="size-full object-cover" />
      ) : (
        <span className="text-sm font-medium">{Array.from(name.trim())[0] || "玩"}</span>
      )}
    </span>
  );
});
