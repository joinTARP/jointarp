import { ArrowLeftRight, ArrowUp, CornerUpLeft, Footprints, Play, Square, X } from "lucide-react";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type MouseEvent,
  type ReactNode,
  type RefObject,
} from "react";

import { Button } from "../../components/ui/button";
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectLabel,
  SelectTrigger,
} from "../../components/ui/select";
import { Tooltip } from "../../components/ui/tooltip";
import { distanceText, summarizePlan, useRoomMaps } from "../maps/map-model";
import { mapUi } from "../maps/map-ui";
import { SpeechControls } from "../tts/SpeechControls";
import type { useSpeech } from "../tts/use-speech";
import type { MentionCandidate } from "./mention";
import { MentionField } from "./MentionField";
import type { ChatComposerController } from "./use-chat-composer";
import type { PlayerProfile } from "./use-player-profile";

import styles from "./ChatPanel.module.css";
const submissionModeOptions = [
  { value: "auto", label: "自动提交" },
  { value: "manual", label: "手动提交" },
] as const;
const bannerEase = [0.22, 1, 0.36, 1] as const;
const trayEnterTransition = { duration: 0.19, ease: bannerEase } as const;
const trayExitTransition = { duration: 0.15, ease: bannerEase } as const;
const useIsomorphicLayoutEffect = typeof document === "undefined" ? useEffect : useLayoutEffect;

/** 计算激活态悬浮托盘需要追加到列表底部的占位高度（扣除输入区顶部渐隐留白）。 */
export function activeTrayReserve(dockHeight: number, activeTrayHeight: number, fadeHeight = 12) {
  if (dockHeight <= 0 || activeTrayHeight <= 0) return 0;
  return Math.max(0, activeTrayHeight - fadeHeight);
}

function ComposerBanner({
  reduced,
  flush = false,
  children,
}: {
  reduced: boolean;
  flush?: boolean;
  children: ReactNode;
}) {
  return (
    <motion.div
      initial={reduced ? false : { opacity: 0, height: 0, y: 8 }}
      animate={{ opacity: 1, height: "auto", y: 0 }}
      exit={reduced ? { opacity: 0 } : { opacity: 0, height: 0, y: 6 }}
      transition={{ duration: reduced ? 0 : 0.22, ease: bannerEase }}
      className={flush ? "relative z-10 overflow-hidden px-4" : "-mx-3 overflow-hidden px-3"}
    >
      <div className={flush ? "pt-2" : "pb-2"}>{children}</div>
    </motion.div>
  );
}

function CompanionActivity({ name }: { name: string }) {
  return (
    <div
      role="status"
      aria-live="polite"
      className={`${styles.companionActivity} text-muted-foreground inline-flex min-h-6 items-center gap-2 rounded-full px-2.5 py-0.5 text-xs`}
    >
      <span
        aria-hidden="true"
        className={`${styles.thinkingDot} size-1.5 shrink-0 rounded-full bg-current`}
      />
      <span>{name}正在考虑是否回应…</span>
    </div>
  );
}

/** 聊天输入区域，包括发送反馈、提交控制与语音开关。 */
export function ChatComposer({
  roomId,
  composer,
  error,
  profile,
  speech,
  mentions,
  onBottomInsetChange,
  relay,
}: {
  roomId: string;
  composer: ChatComposerController;
  error: string;
  profile: PlayerProfile;
  speech: ReturnType<typeof useSpeech>;
  mentions: readonly MentionCandidate[];
  onBottomInsetChange?: (height: number) => void;
  relay?: { pending: boolean; error?: string; reclaim(): void };
}) {
  const { player } = profile;
  const {
    draft,
    draftText,
    setDraft,
    mentionField,
    chatOnly,
    toggleChatOnly,
    sending,
    continuing,
    failedSends,
    pendingRun,
    openingPending,
    activeMessage,
    busy,
    openingInterrupted,
    canContinueOpening,
    continueOpening,
    send,
    changeSubmissionMode,
    continueTurn,
    actOnRun,
    submissionMode,
    pendingIds,
    continueDisabled,
    submissionDisabled,
    sendDisabled,
  } = composer;
  const maps = useRoomMaps(roomId);
  const reducedMotion = Boolean(useReducedMotion());
  const [lastPendingCount, setLastPendingCount] = useState(pendingIds.size);
  if (pendingIds.size && pendingIds.size !== lastPendingCount) setLastPendingCount(pendingIds.size);
  const visiblePendingCount = pendingIds.size || lastPendingCount;
  const plan = composer.plan;
  const planMap = maps.maps.find((item) => item.resource.id === plan?.map);
  const planSummary = plan && planMap ? summarizePlan(planMap, plan) : undefined;
  function focusComposer() {
    mentionField.current?.focus();
  }
  function keepComposerFocus(event: MouseEvent) {
    if (event.button !== 0 || !mentionField.current?.isFocused()) return;
    event.preventDefault();
  }
  function submit() {
    focusComposer();
    void send();
  }
  const backgroundCompanion =
    activeMessage?.companionId && activeMessage.internal ? activeMessage : undefined;
  const dockNode = useRef<HTMLDivElement | null>(null);
  const companionTrayNode = useRef<HTMLDivElement | null>(null);
  const pendingTrayNode = useRef<HTMLDivElement | null>(null);
  const onBottomInsetChangeRef = useRef(onBottomInsetChange);

  // 退场期间 AnimatePresence 仍保留 DOM 节点，占位高度仅统计当前激活的托盘。
  const activeTray = useRef({ companion: false, pending: false });
  useIsomorphicLayoutEffect(() => {
    onBottomInsetChangeRef.current = onBottomInsetChange;
    activeTray.current = {
      companion: !relay && Boolean(backgroundCompanion),
      pending: !relay && composer.showPendingBanner,
    };
  });
  const syncBottomInset = useCallback(() => {
    const dockHeight = dockNode.current?.getBoundingClientRect().height ?? 0;
    const activeTrayHeight =
      (activeTray.current.companion
        ? (companionTrayNode.current?.getBoundingClientRect().height ?? 0)
        : 0) +
      (activeTray.current.pending
        ? (pendingTrayNode.current?.getBoundingClientRect().height ?? 0)
        : 0);
    onBottomInsetChangeRef.current?.(dockHeight + activeTrayReserve(dockHeight, activeTrayHeight));
  }, []);
  const observeNode = useCallback(
    (target: RefObject<HTMLDivElement | null>, node: HTMLDivElement | null) => {
      target.current = node;
      if (!node) return;
      syncBottomInset();
      const observer = new ResizeObserver(syncBottomInset);
      observer.observe(node);
      return () => {
        observer.disconnect();
        if (target.current === node) target.current = null;
      };
    },
    [syncBottomInset],
  );
  const dockRef = useCallback(
    (node: HTMLDivElement | null) => observeNode(dockNode, node),
    [observeNode],
  );
  const companionTrayRef = useCallback(
    (node: HTMLDivElement | null) => observeNode(companionTrayNode, node),
    [observeNode],
  );
  const pendingTrayRef = useCallback(
    (node: HTMLDivElement | null) => observeNode(pendingTrayNode, node),
    [observeNode],
  );
  const hasRelay = Boolean(relay);
  const hasBackgroundCompanion = Boolean(backgroundCompanion);
  // 托盘激活态切换在同一次提交内同步底部占位；尺寸变化已由 ResizeObserver 覆盖，避免每次击键同步回流。
  useIsomorphicLayoutEffect(syncBottomInset, [
    syncBottomInset,
    hasRelay,
    hasBackgroundCompanion,
    composer.showPendingBanner,
  ]);
  const canStop = (busy || Boolean(composer.queuedMessage)) && composer.isHost;
  const stopping = pendingRun !== null;
  const canSendWhileRunning =
    composer.retryingDraft ||
    composer.effectiveChatOnly ||
    Boolean(activeMessage?.companionId) ||
    composer.steeringMode;
  const sendLabel = sending
    ? "发送中"
    : composer.retryingDraft
      ? "重试发送"
      : composer.steeringMode
        ? "插话"
        : "发送消息";
  const stopLabel = stopping ? "正在停止生成" : "停止生成";
  const submissionModeLabel = submissionMode === "auto" ? "自动提交" : "手动提交";
  function stop() {
    const runId = activeMessage?.runId ?? composer.queuedMessage?.id;
    if (runId) void actOnRun(runId);
  }
  if (relay)
    return (
      <div ref={dockRef} className={styles.composerDock}>
        <div aria-hidden="true" className={styles.composerVeil} />
        <div className="relative mx-auto w-full max-w-5xl px-4 pb-4 sm:px-6">
          <div className={`${styles.composerSurface} space-y-2 rounded-2xl p-4`}>
            <div className="flex flex-wrap items-center justify-between gap-3">
              <p role="status" className="text-muted-foreground text-sm">
                {relay.pending
                  ? "等待当前 AI 行动结束后交还控制权…"
                  : "AI 正在接力操控你的角色，接回后即可发言。"}
              </p>
              <Button type="button" size="sm" disabled={relay.pending} onClick={relay.reclaim}>
                {relay.pending ? "正在接回…" : "接回角色"}
              </Button>
            </div>
            {relay.error ? (
              <p role="alert" className="text-destructive text-sm">
                {relay.error}
              </p>
            ) : null}
            {error ? (
              <p role="alert" className="text-destructive text-sm">
                {error}
              </p>
            ) : null}
          </div>
        </div>
      </div>
    );
  return (
    <div ref={dockRef} data-room-composer={roomId} className={styles.composerDock}>
      <div aria-hidden="true" className={styles.composerVeil} />
      <div className="relative mx-auto w-full max-w-5xl px-4 pb-4 sm:px-6">
        <div className="relative">
          {/* 轻量状态条浮在输入区顶边做纯位移进出，与底部占位解耦避免退场抖动。 */}
          <div className="pointer-events-none absolute inset-x-0 bottom-full z-10 overflow-hidden px-4 pt-4">
            <AnimatePresence initial={false}>
              {backgroundCompanion ? (
                <motion.div
                  key="companion-activity"
                  ref={companionTrayRef}
                  initial={reducedMotion ? false : { opacity: 0, y: "100%" }}
                  animate={{
                    opacity: 1,
                    y: 0,
                    transition: reducedMotion ? { duration: 0 } : trayEnterTransition,
                  }}
                  exit={
                    reducedMotion
                      ? { opacity: 0, transition: { duration: 0 } }
                      : { opacity: 0, y: "100%", transition: trayExitTransition }
                  }
                  className="pb-2"
                >
                  <CompanionActivity name={backgroundCompanion.nickname} />
                </motion.div>
              ) : null}
              {composer.showPendingBanner ? (
                <motion.div
                  key="pending-messages"
                  ref={pendingTrayRef}
                  initial={reducedMotion ? false : { opacity: 0, y: "100%" }}
                  animate={{
                    opacity: 1,
                    y: 0,
                    transition: reducedMotion ? { duration: 0 } : trayEnterTransition,
                  }}
                  exit={
                    reducedMotion
                      ? { opacity: 0, transition: { duration: 0 } }
                      : { opacity: 0, y: "100%", transition: trayExitTransition }
                  }
                  className="pointer-events-auto"
                >
                  <div
                    className={`${styles.composerTray} flex items-center justify-between gap-3 rounded-t-xl ${composer.isHost ? "py-1.5 pr-2 pl-3.5" : "px-3.5 py-2"}`}
                  >
                    <p role="status" className="text-muted-foreground text-xs">
                      {composer.isHost
                        ? `已标记 ${visiblePendingCount} 条消息，等待交给主持人`
                        : `已标记 ${visiblePendingCount} 条消息，等待房主交给主持人`}
                    </p>
                    {composer.isHost ? (
                      <Button
                        type="button"
                        size="sm"
                        className="rounded-full"
                        disabled={continueDisabled}
                        onMouseDown={keepComposerFocus}
                        onClick={() => {
                          focusComposer();
                          void continueTurn();
                        }}
                      >
                        <Play className="size-3.5 fill-current" />
                        {continuing ? "正在提交…" : "继续"}
                      </Button>
                    ) : null}
                  </div>
                </motion.div>
              ) : null}
            </AnimatePresence>
          </div>
          <AnimatePresence initial={false}>
            {composer.steering.entries.length ? (
              <ComposerBanner key="steering-queue" reduced={reducedMotion} flush>
                <section
                  aria-label="插话队列"
                  className={`${styles.composerTray} overflow-hidden rounded-t-xl`}
                >
                  <div className="border-border flex items-center justify-between gap-3 border-b px-3.5 py-2">
                    <div className="min-w-0">
                      <p className="flex items-center gap-2 text-xs font-medium">
                        <CornerUpLeft className="size-3.5" />
                        插话队列{" "}
                        <span className="text-muted-foreground font-normal">
                          {composer.steering.entries.length} / 5
                        </span>
                      </p>
                      <p className="text-muted-foreground mt-1 text-xs">
                        {composer.steering.entries.some((e) => e.state === "pending")
                          ? "当前回应与工具结束后接收"
                          : "等待房主提交"}
                      </p>
                    </div>
                    {composer.isHost ? (
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        disabled={
                          composer.steeringWorking ||
                          composer.steering.entries.some((e) => e.state === "claimed") ||
                          Boolean(activeMessage?.companionId)
                        }
                        onClick={() => void composer.submitSteering(busy)}
                      >
                        {composer.steeringWorking
                          ? "正在处理…"
                          : busy
                            ? "直接打断并提交"
                            : "提交给主持"}
                      </Button>
                    ) : null}
                  </div>
                  <ol className="max-h-48 divide-y divide-(--border) overflow-y-auto">
                    {composer.steering.entries.map((entry) => (
                      <li key={entry.id} className="flex items-start gap-3 px-3.5 py-2.5">
                        <div className="min-w-0 flex-1">
                          <p className="text-muted-foreground mb-1 text-xs">
                            {entry.nickname}
                            <span className="ml-2">
                              {entry.state === "claimed"
                                ? "接收中"
                                : entry.state === "manual"
                                  ? "待提交"
                                  : "待接收"}
                            </span>
                          </p>
                          <p className="text-sm leading-5 break-words whitespace-pre-wrap">
                            {entry.text}
                          </p>
                        </div>
                        {composer.isHost || entry.playerId === player?.id ? (
                          <Button
                            type="button"
                            variant="ghost"
                            size="icon"
                            className="text-muted-foreground size-7 shrink-0"
                            aria-label={`删除 ${entry.nickname} 的插话`}
                            disabled={composer.steeringWorking || entry.state === "claimed"}
                            onClick={() => void composer.removeSteering(entry.id)}
                          >
                            <X className="size-3.5" />
                          </Button>
                        ) : null}
                      </li>
                    ))}
                  </ol>
                </section>
              </ComposerBanner>
            ) : null}
            {composer.pendingInput ? (
              <ComposerBanner key="pending-input" reduced={reducedMotion}>
                <div
                  role="status"
                  className={`${styles.composerSurface} flex flex-wrap items-center gap-2 rounded-xl p-3`}
                >
                  <p className="text-muted-foreground flex-1 text-xs">
                    上次行动尚未送达主持。请房主先重试或放弃，期间可以仅聊天。
                  </p>
                  {composer.canResolveInput ? (
                    <>
                      <Button
                        type="button"
                        size="sm"
                        disabled={busy || continuing || sending}
                        onClick={() => void composer.resolveInput("retry")}
                      >
                        重试提交
                      </Button>
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        disabled={busy || continuing || sending}
                        onClick={() => void composer.resolveInput("abandon")}
                      >
                        放弃该批次
                      </Button>
                    </>
                  ) : null}
                </div>
              </ComposerBanner>
            ) : null}
          </AnimatePresence>
          <div
            className={`${styles.composerSurface} ${styles.composer} relative z-20 rounded-2xl p-2.5`}
          >
            {error ? (
              <div role="alert" className="text-destructive mb-3 text-sm leading-6">
                {error}
                {!player ? (
                  <Button variant="ghost" size="sm" onClick={profile.reload}>
                    重新加载玩家
                  </Button>
                ) : null}
              </div>
            ) : null}
            {openingInterrupted ? (
              <div className="mb-3 flex items-center justify-between gap-3 text-sm">
                <span
                  role="status"
                  className={canContinueOpening ? undefined : "text-muted-foreground"}
                >
                  {canContinueOpening
                    ? "开场尚未完成。将从当前游戏状态继续。"
                    : "开场尚未完成，等待房主继续…"}
                </span>
                {canContinueOpening ? (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={openingPending}
                    onMouseDown={keepComposerFocus}
                    onClick={() => {
                      focusComposer();
                      void continueOpening();
                    }}
                  >
                    {openingPending ? "正在开始…" : "继续开场"}
                  </Button>
                ) : null}
              </div>
            ) : null}
            {failedSends.map((failedSend) => (
              <div
                key={failedSend.clientMessageId}
                className="border-border mb-3 flex items-center justify-between gap-3 rounded-lg border px-3 py-2"
              >
                <p className="text-muted-foreground min-w-0 truncate text-xs">
                  发送未确认：{failedSend.text || "移动意图"}
                </p>
                <Button
                  variant="outline"
                  size="sm"
                  disabled={sending}
                  onMouseDown={keepComposerFocus}
                  onClick={() => {
                    focusComposer();
                    void send(failedSend);
                  }}
                >
                  重试发送
                </Button>
              </div>
            ))}
            <form
              noValidate
              onSubmit={(event) => {
                event.preventDefault();
                submit();
              }}
            >
              <MentionField
                ref={mentionField}
                value={draft}
                mentions={mentions}
                placeholder={
                  composer.effectiveChatOnly
                    ? "和同伴聊几句，或 @主持人 询问规则…"
                    : composer.steeringMode
                      ? "补充行动或问题，下一次回应时接收…"
                      : "你想说什么，或做些什么？"
                }
                onChange={setDraft}
                onSubmit={submit}
                onToggleMode={toggleChatOnly}
              />
              <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2 pt-1">
                <div className="flex items-center gap-1.5">
                  {speech.available ? (
                    <div onMouseDownCapture={keepComposerFocus}>
                      <SpeechControls
                        owner={roomId}
                        enabled={Boolean(speech.settings.data?.automatic)}
                        pending={speech.automatic.isPending}
                        onToggle={() =>
                          speech.automatic.mutate({
                            roomId,
                            enabled: !speech.settings.data?.automatic,
                          })
                        }
                        error={speech.settings.error ?? speech.room.error ?? speech.automatic.error}
                      />
                    </div>
                  ) : null}
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    className="text-muted-foreground hover:text-foreground aria-pressed:text-foreground h-8 min-w-18 gap-1.5 rounded-md px-2 text-xs"
                    aria-pressed={chatOnly}
                    tooltip={`${chatOnly ? "聊天不提交行动，AI 队友后续可见；@主持人 可询问规则或澄清描述。切换为行动" : "向主持声明动作、台词或问题，等待回应与裁定。切换为聊天"}（Shift+Tab）；合法 @ 自动归为聊天`}
                    aria-label={`输入模式：${chatOnly ? "聊天" : "行动"}`}
                    aria-keyshortcuts="Shift+Tab"
                    onMouseDown={keepComposerFocus}
                    onClick={toggleChatOnly}
                  >
                    <span>{chatOnly ? "聊天" : "行动"}</span>
                    <ArrowLeftRight aria-hidden="true" className="size-3 opacity-60" />
                  </Button>
                  {maps.own ? (
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      className="text-muted-foreground hover:text-foreground aria-pressed:text-foreground h-8 gap-1.5 rounded-md px-2 text-xs"
                      aria-pressed={Boolean(plan)}
                      disabled={composer.effectiveChatOnly}
                      tooltip={
                        composer.effectiveChatOnly
                          ? "移动意图只能随行动提交"
                          : plan
                            ? "location" in plan
                              ? "更换目标地点"
                              : "编辑移动路线"
                            : "在地图上规划本人角色的移动，随行动一起提交，由主持裁定结果"
                      }
                      onMouseDown={keepComposerFocus}
                      onClick={() => mapUi.open(roomId, { mapId: maps.own!.map, planning: true })}
                    >
                      <Footprints aria-hidden="true" className="size-3.5" />
                      <span>
                        {plan && planSummary && planMap
                          ? planSummary.location
                            ? `移动 · 前往「${planSummary.location.name}」`
                            : `移动 · ${distanceText(planSummary.length, planMap.resource.grid.unit, planSummary.explore)}`
                          : "移动"}
                      </span>
                    </Button>
                  ) : null}
                  {plan ? (
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon"
                      className="text-muted-foreground size-7"
                      aria-label="移除移动意图"
                      tooltip="移除移动意图"
                      onMouseDown={keepComposerFocus}
                      onClick={() => mapUi.setPlan(roomId, undefined)}
                    >
                      <X aria-hidden="true" className="size-3.5" />
                    </Button>
                  ) : null}
                  <AnimatePresence initial={false}>
                    {composer.automaticChat ? (
                      <motion.span
                        key="automatic-chat"
                        role="status"
                        initial={reducedMotion ? false : { opacity: 0, x: -4 }}
                        animate={{ opacity: 1, x: 0 }}
                        exit={reducedMotion ? { opacity: 0 } : { opacity: 0, x: -4 }}
                        transition={{ duration: reducedMotion ? 0 : 0.16, ease: bannerEase }}
                        className="text-muted-foreground text-[11px]"
                      >
                        由 @ 自动转为聊天
                      </motion.span>
                    ) : null}
                  </AnimatePresence>
                </div>
                <div className="ml-auto flex shrink-0 items-center justify-end gap-2">
                  {composer.isHost ? (
                    <Select
                      value={submissionMode}
                      items={submissionModeOptions}
                      disabled={submissionDisabled}
                      onValueChange={(value) => {
                        if (value === "auto" || value === "manual")
                          void changeSubmissionMode(value);
                      }}
                    >
                      <SelectTrigger
                        type="button"
                        aria-label={`提交方式：${submissionModeLabel}`}
                        className="text-muted-foreground h-8 px-2.5 text-xs"
                      >
                        {submissionModeLabel}
                      </SelectTrigger>
                      <SelectContent
                        side="top"
                        align="end"
                        alignItemWithTrigger={false}
                        sideOffset={8}
                        className="w-72 max-w-[calc(100vw-2rem)] min-w-0 p-1"
                      >
                        <SelectGroup>
                          <SelectLabel>提交方式</SelectLabel>
                          <SelectItem value="auto" className="items-start px-2.5 py-2.5 pr-8">
                            <span className="flex min-w-0 flex-col whitespace-normal">
                              <span className="font-medium">自动提交</span>
                              <span className="text-muted-foreground mt-0.5 text-xs leading-5">
                                普通发言发送后立即交给主持；AI 队友的待裁定行动也会自动提交。
                              </span>
                            </span>
                          </SelectItem>
                          <SelectItem value="manual" className="items-start px-2.5 py-2.5 pr-8">
                            <span className="flex min-w-0 flex-col whitespace-normal">
                              <span className="font-medium">手动提交</span>
                              <span className="text-muted-foreground mt-0.5 text-xs leading-5">
                                发言先留在聊天中；点击「继续」后，待提交消息和队友最后一条行动一起交给主持。
                              </span>
                            </span>
                          </SelectItem>
                        </SelectGroup>
                      </SelectContent>
                    </Select>
                  ) : (
                    <Tooltip content={`当前为${submissionModeLabel}，由房主切换`}>
                      <span
                        tabIndex={0}
                        aria-label={`提交方式：${submissionModeLabel}，由房主切换`}
                        className="text-muted-foreground bg-muted/60 focus-visible:ring-ring inline-flex h-8 cursor-default items-center rounded-lg px-2.5 text-xs outline-none select-none focus-visible:ring-1"
                      >
                        {submissionModeLabel}
                      </span>
                    </Tooltip>
                  )}
                  <AnimatePresence initial={false}>
                    {canStop && canSendWhileRunning && draftText.trim() ? (
                      <motion.div
                        key="secondary-send"
                        initial={reducedMotion ? false : { opacity: 0, scale: 0.78, width: 0 }}
                        animate={{ opacity: 1, scale: 1, width: 32 }}
                        exit={
                          reducedMotion ? { opacity: 0 } : { opacity: 0, scale: 0.78, width: 0 }
                        }
                        transition={{ duration: reducedMotion ? 0 : 0.16, ease: bannerEase }}
                        className="overflow-hidden"
                      >
                        <Button
                          type="submit"
                          variant="outline"
                          size="icon"
                          className="border-border/70 text-muted-foreground hover:text-foreground size-8 rounded-full"
                          aria-label={sendLabel}
                          tooltip={sendLabel}
                          aria-busy={sending}
                          disabled={sendDisabled || stopping}
                          onMouseDown={keepComposerFocus}
                        >
                          <ArrowUp aria-hidden="true" className="size-4" strokeWidth={2.25} />
                        </Button>
                      </motion.div>
                    ) : null}
                  </AnimatePresence>
                  <Button
                    type={canStop ? "button" : "submit"}
                    size="icon"
                    className="size-8 rounded-full transition-[background-color,transform] active:scale-95 motion-reduce:transform-none"
                    aria-label={canStop ? stopLabel : sendLabel}
                    tooltip={canStop ? stopLabel : sendLabel}
                    aria-busy={canStop ? stopping : sending}
                    disabled={canStop ? stopping : sendDisabled}
                    onMouseDown={keepComposerFocus}
                    onClick={canStop ? stop : undefined}
                  >
                    <AnimatePresence mode="wait" initial={false}>
                      {canStop ? (
                        <motion.span
                          key="stop-icon"
                          initial={reducedMotion ? false : { opacity: 0, scale: 0.7 }}
                          animate={{ opacity: 1, scale: 1 }}
                          exit={reducedMotion ? { opacity: 0 } : { opacity: 0, scale: 0.7 }}
                          transition={{ duration: reducedMotion ? 0 : 0.13, ease: bannerEase }}
                          className="inline-flex items-center justify-center"
                        >
                          <Square aria-hidden="true" className="size-3 fill-current stroke-0" />
                        </motion.span>
                      ) : (
                        <motion.span
                          key="send-icon"
                          initial={reducedMotion ? false : { opacity: 0, scale: 0.7 }}
                          animate={{ opacity: 1, scale: 1 }}
                          exit={reducedMotion ? { opacity: 0 } : { opacity: 0, scale: 0.7 }}
                          transition={{ duration: reducedMotion ? 0 : 0.13, ease: bannerEase }}
                          className="inline-flex items-center justify-center"
                        >
                          <ArrowUp aria-hidden="true" className="size-4" strokeWidth={2.25} />
                        </motion.span>
                      )}
                    </AnimatePresence>
                  </Button>
                </div>
              </div>
            </form>
          </div>
        </div>
      </div>
    </div>
  );
}
