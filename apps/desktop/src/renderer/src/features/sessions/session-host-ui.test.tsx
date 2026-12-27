import { expect, mock, test } from "bun:test";

import type { ChatMessage } from "@jointarp/core/shared/game";
import { renderToStaticMarkup } from "react-dom/server";

import type { ChatComposerController } from "./use-chat-composer";

mock.module("../../desktop-rpc", () => ({
  desktopRpc: { game: { launch: { chooseStart: async () => {} } } },
  desktopOrpc: {},
}));
mock.module("./use-room-state", () => ({
  roomDocuments: () => [],
  roomEntitiesDocuments: () => [],
  useRoomError: () => null,
  useRoomLaunch: () => ({ data: undefined, error: null, refetch: async () => ({}) }),
  useRoomReplica: () => undefined,
  useRoomReplicaSelector: (_roomId: string, selector: (replica: undefined) => unknown) =>
    selector(undefined),
  useRoomSession: () => undefined,
}));
mock.module("../maps/map-model", () => ({
  distanceText: () => "",
  summarizePlan: () => undefined,
  useRoomMaps: () => ({ maps: [], own: undefined }),
}));

const { TooltipProvider } = await import("../../components/ui/tooltip");
const { LaunchCard } = await import("./LaunchCard");
const { ChatComposer, activeTrayReserve } = await import("./ChatComposer");
const { planBottomInsetChange } = await import("./ChatMessageList");

test("开局方案卡片对房主显示可点击按钮，对客机显示只读等待提示与方案预览", () => {
  const startCard: Extract<ChatMessage, { kind: "card" }> = {
    id: "start-card",
    roomId: "room-start",
    sequence: 1,
    revision: 0,
    kind: "card",
    status: "running",
    createdAt: "2026-01-01T00:00:00.000Z",
    senderId: "system",
    nickname: "系统",
    card: {
      type: "start",
      options: [
        { id: "a", label: "经典开局", detail: "从酒馆出发" },
        { id: "b", label: "快速切入", detail: "直接进入地下城" },
      ],
    },
  };

  const hostHtml = renderToStaticMarkup(
    <LaunchCard message={startCard} roomId="room-start" isHost />,
  );
  expect(hostHtml).toContain("<button");
  expect(hostHtml).toContain("经典开局");
  expect(hostHtml).not.toContain("等待房主选择开局方案…");

  const guestHtml = renderToStaticMarkup(
    <LaunchCard message={startCard} roomId="room-start" isHost={false} />,
  );
  expect(guestHtml).toContain("等待房主选择开局方案…");
  expect(guestHtml).toContain("经典开局");
  expect(guestHtml).toContain("快速切入");
  expect(guestHtml).not.toContain("<button");
});

test("聊天输入区按房主与客机权限区分开场继续、手动继续和提交方式展示", () => {
  const makeComposer = (
    isHost: boolean,
    overrides: Partial<ChatComposerController> = {},
  ): ChatComposerController => ({
    steering: { enabled: false, revision: 0, entries: [] },
    isHost,
    steeringMode: false,
    retryingDraft: false,
    steeringWorking: false,
    removeSteering: async () => {},
    submitSteering: async () => {},
    draft: [],
    draftText: "",
    plan: undefined,
    setDraft: () => {},
    mentionField: { current: null },
    quickMention: () => {},
    chatOnly: false,
    effectiveChatOnly: false,
    automaticChat: false,
    queuedMessage: undefined,
    toggleChatOnly: () => {},
    sending: false,
    continuing: false,
    modeChanging: false,
    failedSends: [],
    pendingRun: null,
    openingPending: false,
    activeMessage: undefined,
    busy: false,
    chatStatus: "",
    openingInterrupted: true,
    canContinueOpening: isHost,
    continueOpening: async () => {},
    send: async () => {},
    changeSubmissionMode: async () => {},
    continueTurn: async () => {},
    pendingInput: undefined,
    canResolveInput: isHost,
    resolveInput: async () => {},
    convertToChat: async () => {},
    convertingMessageId: null,
    actOnRun: async () => {},
    submissionMode: "manual",
    pendingIds: new Set(["m1", "m2"]),
    showPendingBanner: true,
    continueDisabled: !isHost,
    submissionDisabled: !isHost,
    sendDisabled: true,
    ...overrides,
  });

  const renderComposer = (isHost: boolean, overrides: Partial<ChatComposerController> = {}) =>
    renderToStaticMarkup(
      <TooltipProvider>
        <ChatComposer
          roomId="room-composer"
          composer={makeComposer(isHost, overrides)}
          error=""
          profile={
            {
              player: { id: "p1", nickname: "测试玩家" },
              loading: false,
              reload: () => {},
              update: async () => ({ id: "p1", nickname: "测试玩家" }),
            } as unknown as Parameters<typeof ChatComposer>[0]["profile"]
          }
          speech={
            {
              available: false,
              settings: { data: undefined, error: null },
              room: { error: null },
              automatic: { isPending: false, error: null, mutate: () => {} },
            } as unknown as Parameters<typeof ChatComposer>[0]["speech"]
          }
          mentions={[]}
        />
      </TooltipProvider>,
    );

  const hostHtml = renderComposer(true);
  expect(hostHtml).toContain("开场尚未完成。将从当前游戏状态继续。");
  expect(hostHtml).toContain("继续开场");
  expect(hostHtml).toContain("已标记 2 条消息，等待交给主持人");
  expect(hostHtml).toContain('data-slot="select-trigger"');

  const guestHtml = renderComposer(false);
  expect(guestHtml).toContain("开场尚未完成，等待房主继续…");
  expect(guestHtml).not.toContain("继续开场");
  expect(guestHtml).toContain("已标记 2 条消息，等待房主交给主持人");
  expect(guestHtml).not.toContain(">继续<");
  expect(guestHtml).not.toContain('data-slot="select-trigger"');
  expect(guestHtml).toContain('aria-label="提交方式：手动提交，由房主切换"');

  const autoHandoffHtml = renderComposer(true, {
    submissionMode: "auto",
    pendingIds: new Set(["m1"]),
    showPendingBanner: false,
  });
  expect(autoHandoffHtml).not.toContain("已标记 1 条消息");

  const pendingInputHtml = renderComposer(true, {
    pendingInput: { runId: "run-1", batchId: "batch-1" },
  });
  expect(pendingInputHtml).toContain("上次行动尚未送达主持");
  expect(pendingInputHtml).toContain("重试提交");
  expect(pendingInputHtml).toContain("放弃该批次");
});

test("悬浮托盘占位仅统计激活高度并扣除渐隐区，常态零预留", () => {
  expect(activeTrayReserve(108, 0)).toBe(0);
  expect(activeTrayReserve(0, 44)).toBe(0);
  expect(activeTrayReserve(108, 44)).toBe(32);
  expect(activeTrayReserve(108, 32 + 44)).toBe(64);
  expect(activeTrayReserve(108, 10)).toBe(0);
});

test("底部占位变化按补位抵消、无补位收缩与部分补位防上冲决策", () => {
  // 点击「继续」：新消息 +68px 与托盘消失 -32px 同帧抵消，净增量交给 followBottom 平滑追随
  expect(
    planBottomInsetChange({
      currentSpacer: 140,
      targetSpacer: 108,
      scrollHeight: 1208,
      clientHeight: 600,
      scrollTop: 540,
      positioned: true,
      atBottom: true,
      reducedMotion: false,
    }),
  ).toEqual({ kind: "snap", spacer: 108, follow: true });

  // 撤回最后一条待提交行动：无新消息补位，从当前高度平滑收缩
  expect(
    planBottomInsetChange({
      currentSpacer: 140,
      targetSpacer: 108,
      scrollHeight: 1140,
      clientHeight: 600,
      scrollTop: 540,
      positioned: true,
      atBottom: true,
      reducedMotion: false,
    }),
  ).toEqual({ kind: "shrink", startSpacer: 140, targetSpacer: 108 });

  // 部分补位（新消息 +24px、托盘 -32px）：先抵消 24px 避免上冲，再平滑收缩剩余 8px
  expect(
    planBottomInsetChange({
      currentSpacer: 140,
      targetSpacer: 108,
      scrollHeight: 1164,
      clientHeight: 600,
      scrollTop: 540,
      positioned: true,
      atBottom: true,
      reducedMotion: false,
    }),
  ).toEqual({ kind: "shrink", startSpacer: 116, targetSpacer: 108 });

  // 占位增大：直接更新 spacer 并交给 followBottom 平滑追随
  expect(
    planBottomInsetChange({
      currentSpacer: 108,
      targetSpacer: 140,
      scrollHeight: 1108,
      clientHeight: 600,
      scrollTop: 508,
      positioned: true,
      atBottom: true,
      reducedMotion: false,
    }),
  ).toEqual({ kind: "snap", spacer: 140, follow: true });

  // 未定位、离底、减少动效或不足一屏：不启动收缩动画
  expect(
    planBottomInsetChange({
      currentSpacer: 140,
      targetSpacer: 108,
      scrollHeight: 1140,
      clientHeight: 600,
      scrollTop: 200,
      positioned: true,
      atBottom: false,
      reducedMotion: false,
    }),
  ).toEqual({ kind: "snap", spacer: 108, follow: false });

  expect(
    planBottomInsetChange({
      currentSpacer: 140,
      targetSpacer: 108,
      scrollHeight: 400,
      clientHeight: 600,
      scrollTop: 0,
      positioned: true,
      atBottom: true,
      reducedMotion: false,
    }),
  ).toEqual({ kind: "snap", spacer: 108, follow: false });

  expect(
    planBottomInsetChange({
      currentSpacer: 140,
      targetSpacer: 108,
      scrollHeight: 1140,
      clientHeight: 600,
      scrollTop: 540,
      positioned: true,
      atBottom: true,
      reducedMotion: true,
    }),
  ).toEqual({ kind: "snap", spacer: 108, follow: true });
});
