import { useVirtualizer, type ReactVirtualizer } from "@tanstack/react-virtual";
import { ArrowDown } from "lucide-react";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import {
  memo,
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
  type Ref,
  type RefObject,
} from "react";

import { Button } from "../../components/ui/button";
import { ScrollAreaPane } from "../../components/ui/scroll-area";
import type { ChatTimelineEntry } from "./chat-timeline";
import { VirtualHeightEstimator } from "./virtual-height-estimator";

import styles from "./ChatPanel.module.css";

const bottomThreshold = 80;
const shrinkTau = 45;
const pillEase = [0.22, 1, 0.36, 1] as const;

export type BottomInsetPlan =
  | { kind: "snap"; spacer: number; follow: boolean }
  | { kind: "shrink"; startSpacer: number; targetSpacer: number };

/** 决策底部占位变化：有补位时一步抵消交给追底，无补位时平滑收缩剩余差值。 */
export function planBottomInsetChange(params: {
  currentSpacer: number;
  targetSpacer: number;
  scrollHeight: number;
  clientHeight: number;
  scrollTop: number;
  positioned: boolean;
  atBottom: boolean;
  reducedMotion: boolean;
}): BottomInsetPlan {
  const {
    currentSpacer,
    targetSpacer,
    scrollHeight,
    clientHeight,
    scrollTop,
    positioned,
    atBottom,
    reducedMotion,
  } = params;
  if (!positioned || !atBottom || reducedMotion)
    return { kind: "snap", spacer: targetSpacer, follow: positioned && atBottom };
  if (targetSpacer >= currentSpacer) return { kind: "snap", spacer: targetSpacer, follow: true };
  const contentHeight = Math.max(0, scrollHeight - currentSpacer);
  const nextMaxScroll = Math.max(0, contentHeight + targetSpacer - clientHeight);
  if (scrollTop <= nextMaxScroll + 0.5) {
    return {
      kind: "snap",
      spacer: targetSpacer,
      follow: nextMaxScroll - scrollTop >= 0.5,
    };
  }
  // 先抵消已增长的内容高度避免上冲，再对超出部分做平滑收缩。
  const neededSpacer = scrollTop + clientHeight - contentHeight;
  const startSpacer = Math.min(currentSpacer, Math.max(targetSpacer, neededSpacer));
  if (startSpacer - targetSpacer < 0.5)
    return { kind: "snap", spacer: targetSpacer, follow: false };
  return { kind: "shrink", startSpacer, targetSpacer };
}

export interface ChatMessageListHandle {
  scrollToBottom: () => void;
  /** 同步浮在列表底部的输入区高度（直接改写占位 DOM，动画期间不触发 React 重渲染）。 */
  setBottomInset: (height: number) => void;
}

// TanStack Virtual 在同一实例上更新可见范围。每次渲染都读取本次快照，避免缓存过期的行。
function useVirtualChatRows(
  entries: ChatTimelineEntry[],
  hasMore: boolean,
  viewport: RefObject<HTMLDivElement | null>,
  atBottom: RefObject<boolean>,
  positioned: RefObject<boolean>,
  reducedMotion: boolean,
  onVirtualizerChange: () => void,
  heightEstimator: VirtualHeightEstimator,
) {
  const count = entries.length;
  const getItemKey = useCallback((index: number) => entries[index]!.key, [entries]);
  const virtualizer = useVirtualizer<HTMLDivElement, HTMLDivElement>({
    count,
    getScrollElement: () => viewport.current,
    getItemKey,
    estimateSize: (index) => {
      const entry = entries[index];
      return entry ? heightEstimator.estimate(entry) : 320;
    },
    overscan: 4,
    // 测量补偿只更新位置和总高度，避免同一批新行反复触发 React 渲染。
    directDomUpdates: true,
    // 下一帧测量避免容器高度更新反复触发 ResizeObserver；滚动独立平滑追随。
    useAnimationFrameWithResizeObserver: true,
    paddingStart: hasMore ? 72 : 8,
    paddingEnd: 12,
    anchorTo: "end",
    // 保留前插历史的锚定；底部追随统一由帧动画处理，不再逐行硬跳。
    followOnAppend: false,
    scrollEndThreshold: -1,
    onChange: onVirtualizerChange,
  });
  // 跟随时避免虚拟列表的尺寸补偿和帧动画同时写 scrollTop。
  // 阅读历史时恢复默认补偿，保住视口上方行的测量锚点。
  virtualizer.shouldAdjustScrollPositionOnItemSizeChange = atBottom.current
    ? () => false
    : undefined;
  // 仅给定位后追加到尾部的新消息柔和淡入，历史消息与前插翻页不触发动画。
  const knownKeys = useRef<Set<string> | null>(null);
  const animatedKeys = useRef<Set<string>>(new Set());
  if (entries.length) {
    if (knownKeys.current === null) {
      knownKeys.current = new Set(entries.map((entry) => entry.key));
    } else {
      let lastKnownIndex = -1;
      for (let i = entries.length - 1; i >= 0; i--) {
        if (knownKeys.current.has(entries[i]!.key)) {
          lastKnownIndex = i;
          break;
        }
      }
      for (let i = 0; i < entries.length; i++) {
        const key = entries[i]!.key;
        if (!knownKeys.current.has(key)) {
          knownKeys.current.add(key);
          if (positioned.current && !reducedMotion && i > lastKnownIndex)
            animatedKeys.current.add(key);
        }
      }
    }
  }

  const rows = virtualizer.getVirtualItems().map((item) => ({
    item,
    entering: animatedKeys.current.has(entries[item.index]!.key),
  }));
  return {
    virtualizer,
    rows,
    measureElement: virtualizer.measureElement,
    containerRef: virtualizer.containerRef,
    finishAnimation: (key: string) => animatedKeys.current.delete(key),
  };
}

function resizeRows(
  virtualizer: ReactVirtualizer<HTMLDivElement, HTMLDivElement>,
  updates: Array<[number, number]>,
  syncingLayout: RefObject<boolean>,
) {
  syncingLayout.current = true;
  try {
    for (const [index, measured] of updates) virtualizer.resizeItem(index, measured);
  } finally {
    syncingLayout.current = false;
  }
}

export const ChatMessageList = memo(function ChatMessageList({
  ref,
  entries,
  renderMessage,
  hasMore,
  loadingHistory,
  onLoadOlder,
  onBottomChange,
  unread,
  emptyState,
}: {
  ref?: Ref<ChatMessageListHandle>;
  entries: ChatTimelineEntry[];
  renderMessage: (entry: ChatTimelineEntry) => ReactNode;
  hasMore: boolean;
  loadingHistory: boolean;
  onLoadOlder: () => void;
  onBottomChange: (atBottom: boolean) => void;
  unread: boolean;
  emptyState: ReactNode;
}) {
  const viewport = useRef<HTMLDivElement>(null);
  const spacer = useRef<HTMLDivElement>(null);
  const emptyContainer = useRef<HTMLDivElement>(null);
  const jumpButton = useRef<HTMLDivElement>(null);
  const targetInset = useRef(0);
  const currentSpacer = useRef(0);
  const positioned = useRef(false);
  const atBottom = useRef(true);
  const syncingLayout = useRef(false);
  const reducedMotion = Boolean(useReducedMotion());
  const followFrame = useRef<number | undefined>(undefined);
  const shrinkFrame = useRef<number | undefined>(undefined);
  const followPos = useRef<number | undefined>(undefined);
  const writtenScrollTop = useRef<number | undefined>(undefined);
  const lastScrollTop = useRef(0);
  const [awayFromBottom, setAwayFromBottom] = useState(false);

  const applySpacerHeight = useCallback((height: number) => {
    currentSpacer.current = height;
    if (spacer.current) spacer.current.style.height = `${height}px`;
  }, []);
  const syncClampedScroll = useCallback((element: HTMLDivElement) => {
    const top = element.scrollTop;
    if (top < lastScrollTop.current) {
      if (followPos.current !== undefined) followPos.current = Math.min(followPos.current, top);
      writtenScrollTop.current = top;
      lastScrollTop.current = top;
    }
  }, []);
  const cancelFollowFrame = useCallback(() => {
    if (followFrame.current !== undefined) cancelAnimationFrame(followFrame.current);
    followFrame.current = undefined;
  }, []);
  const cancelShrinkFrame = useCallback(() => {
    if (shrinkFrame.current !== undefined) cancelAnimationFrame(shrinkFrame.current);
    shrinkFrame.current = undefined;
  }, []);
  const stopFollowing = useCallback(() => {
    cancelFollowFrame();
    followPos.current = undefined;
    if (shrinkFrame.current !== undefined) {
      cancelShrinkFrame();
      applySpacerHeight(targetInset.current);
      // 中止收缩若触发浏览器钳制 scrollTop，保留基准避免 onScroll 误把离底翻回贴底。
      if (viewport.current) syncClampedScroll(viewport.current);
      return;
    }
    writtenScrollTop.current = undefined;
  }, [applySpacerHeight, cancelFollowFrame, cancelShrinkFrame, syncClampedScroll]);
  const followBottom = useCallback(() => {
    if (!atBottom.current || !positioned.current) return;
    const current = viewport.current;
    if (!current) return;
    if (shrinkFrame.current !== undefined) {
      const plan = planBottomInsetChange({
        currentSpacer: currentSpacer.current,
        targetSpacer: targetInset.current,
        scrollHeight: current.scrollHeight,
        clientHeight: current.clientHeight,
        scrollTop: current.scrollTop,
        positioned: positioned.current,
        atBottom: atBottom.current,
        reducedMotion,
      });
      if (plan.kind === "shrink") {
        if (plan.startSpacer < currentSpacer.current) {
          applySpacerHeight(plan.startSpacer);
          syncClampedScroll(current);
        }
        return;
      }
      cancelShrinkFrame();
      applySpacerHeight(plan.spacer);
      syncClampedScroll(current);
    }
    if (followFrame.current !== undefined) return;
    const initialTarget = Math.max(0, current.scrollHeight - current.clientHeight);
    if (initialTarget - current.scrollTop < 0.5) return;
    if (reducedMotion) {
      current.scrollTop = initialTarget;
      followPos.current = initialTarget;
      writtenScrollTop.current = current.scrollTop;
      lastScrollTop.current = current.scrollTop;
      return;
    }
    if (followPos.current === undefined || Math.abs(current.scrollTop - followPos.current) > 1.5)
      followPos.current = current.scrollTop;
    let previous: number | undefined;
    const step = (time: number) => {
      followFrame.current = undefined;
      const element = viewport.current;
      if (!element || !atBottom.current) return;
      const target = Math.max(0, element.scrollHeight - element.clientHeight);
      const x = followPos.current ?? element.scrollTop;
      const distance = target - x;
      if (distance <= 0.5) {
        element.scrollTop = target;
        followPos.current = target;
        writtenScrollTop.current = element.scrollTop;
        lastScrollTop.current = element.scrollTop;
        return;
      }
      // 目标随内容高度更新，避免反复启动原生 smooth 滚动造成停顿；浮点累计避免高刷屏亚像素截断。
      const dt = previous === undefined ? 16 : Math.max(0, time - previous);
      previous = time;
      const amount = 1 - Math.exp(-dt / 65);
      const nextX = x + distance * amount;
      followPos.current = nextX;
      element.scrollTop = nextX;
      writtenScrollTop.current = element.scrollTop;
      lastScrollTop.current = element.scrollTop;
      if (target - nextX >= 0.5) followFrame.current = requestAnimationFrame(step);
    };
    followFrame.current = requestAnimationFrame(step);
  }, [applySpacerHeight, cancelShrinkFrame, reducedMotion, syncClampedScroll]);
  const startShrink = useCallback(() => {
    if (shrinkFrame.current !== undefined) return;
    let previous: number | undefined;
    const step = (time: number) => {
      shrinkFrame.current = undefined;
      const element = viewport.current;
      if (!element || !atBottom.current) {
        applySpacerHeight(targetInset.current);
        if (element) syncClampedScroll(element);
        return;
      }
      const plan = planBottomInsetChange({
        currentSpacer: currentSpacer.current,
        targetSpacer: targetInset.current,
        scrollHeight: element.scrollHeight,
        clientHeight: element.clientHeight,
        scrollTop: element.scrollTop,
        positioned: positioned.current,
        atBottom: atBottom.current,
        reducedMotion,
      });
      if (plan.kind === "snap") {
        applySpacerHeight(plan.spacer);
        syncClampedScroll(element);
        if (plan.follow) followBottom();
        return;
      }
      const dt = previous === undefined ? 16 : Math.max(0, time - previous);
      previous = time;
      const remaining = plan.startSpacer - plan.targetSpacer;
      const next = plan.targetSpacer + remaining * Math.exp(-dt / shrinkTau);
      const settled = next - plan.targetSpacer <= 0.5;
      applySpacerHeight(settled ? plan.targetSpacer : next);
      const top = element.scrollTop;
      followPos.current = top;
      writtenScrollTop.current = top;
      lastScrollTop.current = top;
      if (!settled) shrinkFrame.current = requestAnimationFrame(step);
    };
    shrinkFrame.current = requestAnimationFrame(step);
  }, [applySpacerHeight, followBottom, reducedMotion, syncClampedScroll]);
  const onVirtualizerChange = useCallback(() => {
    if (!syncingLayout.current) followBottom();
  }, [followBottom]);
  const count = entries.length;
  const [heightEstimator] = useState(() => new VirtualHeightEstimator());
  const { virtualizer, rows, measureElement, containerRef, finishAnimation } = useVirtualChatRows(
    entries,
    hasMore,
    viewport,
    atBottom,
    positioned,
    reducedMotion,
    onVirtualizerChange,
    heightEstimator,
  );
  const syncMountedSizes = useCallback(() => {
    // 两阶段先批量读 offsetHeight，再批量写 resizeItem，避免循环内读写交错引发强制同步回流。
    const updates: Array<[number, number]> = [];
    for (const item of virtualizer.getVirtualItems()) {
      const node = virtualizer.elementsCache.get(item.key);
      if (!node?.isConnected) continue;
      const measured = node.offsetHeight;
      if (virtualizer.itemSizeCache.get(item.key) !== measured)
        updates.push([item.index, measured]);
      const entry = entries[item.index];
      if (entry) heightEstimator.record(entry, measured);
    }
    if (!updates.length) return;
    resizeRows(virtualizer, updates, syncingLayout);
  }, [entries, heightEstimator, virtualizer]);
  const updateBottom = useCallback(
    (value: boolean) => {
      if (atBottom.current === value) return;
      atBottom.current = value;
      if (!value) stopFollowing();
      setAwayFromBottom(!value);
      onBottomChange(value);
    },
    [onBottomChange, stopFollowing],
  );
  const scrollToBottom = useCallback(() => {
    atBottom.current = true;
    setAwayFromBottom(false);
    onBottomChange(true);
    if (shrinkFrame.current !== undefined) {
      cancelShrinkFrame();
      applySpacerHeight(targetInset.current);
    }
    followBottom();
  }, [applySpacerHeight, cancelShrinkFrame, onBottomChange, followBottom]);
  const setBottomInset = useCallback(
    (nextHeight: number) => {
      const height = Math.max(0, nextHeight);
      if (Math.abs(height - targetInset.current) < 0.01) return;
      targetInset.current = height;
      if (emptyContainer.current) emptyContainer.current.style.paddingBottom = `${20 + height}px`;
      if (jumpButton.current) jumpButton.current.style.bottom = `${height + 8}px`;
      const element = viewport.current;
      if (!element) {
        cancelShrinkFrame();
        applySpacerHeight(height);
        return;
      }
      const plan = planBottomInsetChange({
        currentSpacer: currentSpacer.current,
        targetSpacer: height,
        scrollHeight: element.scrollHeight,
        clientHeight: element.clientHeight,
        scrollTop: element.scrollTop,
        positioned: positioned.current,
        atBottom: atBottom.current,
        reducedMotion,
      });
      if (plan.kind === "snap") {
        cancelShrinkFrame();
        applySpacerHeight(plan.spacer);
        syncClampedScroll(element);
        if (plan.follow) {
          followBottom();
        } else if (
          positioned.current &&
          atBottom.current &&
          Math.max(0, element.scrollHeight - element.clientHeight) - element.scrollTop < 0.5
        ) {
          cancelFollowFrame();
          followPos.current = element.scrollTop;
        }
        return;
      }
      cancelFollowFrame();
      if (plan.startSpacer < currentSpacer.current) {
        applySpacerHeight(plan.startSpacer);
        syncClampedScroll(element);
      }
      startShrink();
    },
    [
      applySpacerHeight,
      cancelFollowFrame,
      cancelShrinkFrame,
      followBottom,
      reducedMotion,
      startShrink,
      syncClampedScroll,
    ],
  );
  useImperativeHandle(ref, () => ({ scrollToBottom, setBottomInset }), [
    scrollToBottom,
    setBottomInset,
  ]);

  useLayoutEffect(() => {
    if (!count || positioned.current) return;
    positioned.current = true;
    // 初次打开历史直接定位到底部（包含输入区占位），后续增量才平滑追随。
    cancelShrinkFrame();
    applySpacerHeight(targetInset.current);
    virtualizer.scrollToEnd();
    const element = viewport.current;
    if (element) {
      const target = Math.max(0, element.scrollHeight - element.clientHeight);
      element.scrollTop = target;
      followPos.current = target;
      writtenScrollTop.current = element.scrollTop;
      lastScrollTop.current = element.scrollTop;
    }
  }, [applySpacerHeight, cancelShrinkFrame, count, virtualizer]);

  useLayoutEffect(() => {
    if (!positioned.current) return;
    const element = viewport.current;
    if (!element) return;
    if (atBottom.current) {
      // 追随滚动期间 virtualizer 会跳过新挂载行即时测量，队友拆分等变更也会延迟到下一帧 ResizeObserver；
      // 绘制前同步可见项真实高度，消除估算偏大或拆分导致的超调回弹。
      syncMountedSizes();
      if (shrinkFrame.current !== undefined) {
        followBottom();
        return;
      }
      const maxScroll = Math.max(0, element.scrollHeight - element.clientHeight);
      syncClampedScroll(element);
      if (maxScroll - element.scrollTop < 0.5) {
        cancelFollowFrame();
        followPos.current = element.scrollTop;
        return;
      }
    }
    followBottom();
  }, [cancelFollowFrame, entries, followBottom, syncClampedScroll, syncMountedSizes]);

  useEffect(() => {
    const element = viewport.current;
    if (!element) return;
    // 消息高度交给虚拟列表测量；窗口改变视口高度时继续贴底。
    const observer = new ResizeObserver(followBottom);
    observer.observe(element);
    return () => {
      observer.disconnect();
      stopFollowing();
    };
  }, [followBottom, stopFollowing]);

  return (
    <>
      <ScrollAreaPane
        viewportRef={viewport}
        viewportProps={{
          onWheel: (event) => {
            if (event.deltaY < 0) updateBottom(false);
          },
          onTouchStart: () => updateBottom(false),
          onKeyDown: (event) => {
            if (["ArrowUp", "PageUp", "Home"].includes(event.key)) updateBottom(false);
          },
          onScroll: (event) => {
            const element = event.currentTarget;
            const top = element.scrollTop;
            const programmed =
              writtenScrollTop.current !== undefined &&
              Math.abs(top - writtenScrollTop.current) <= 1.5;
            const upwards = top < lastScrollTop.current;
            lastScrollTop.current = top;
            if (programmed) return;
            if (upwards && element.scrollHeight - top - element.clientHeight > 1)
              updateBottom(false);
            else if (element.scrollHeight - top - element.clientHeight <= bottomThreshold) {
              updateBottom(true);
              followBottom();
            }
          },
        }}
        className="min-h-0 flex-1 [&>[data-slot=scroll-area-scrollbar]]:z-30"
        viewportClassName="[scrollbar-gutter:stable] overscroll-contain [overflow-anchor:none]"
        scrollbarVisibility="interaction"
      >
        {!count && !hasMore ? (
          <div
            ref={(node) => {
              emptyContainer.current = node;
              if (node) node.style.paddingBottom = `${20 + targetInset.current}px`;
            }}
            className="mx-auto w-full max-w-5xl pt-2"
          >
            {emptyState}
          </div>
        ) : (
          <>
            <div ref={containerRef} className="relative mx-auto w-full max-w-5xl">
              {hasMore ? (
                // 加载入口不参与消息锚定，位于顶部时也能保住前插前的第一条消息。
                <div className="absolute inset-x-0 top-2 flex h-16 items-center justify-center">
                  <Button variant="ghost" size="sm" disabled={loadingHistory} onClick={onLoadOlder}>
                    {loadingHistory ? "正在读取…" : "读取更早的日志"}
                  </Button>
                </div>
              ) : null}
              {rows.map(({ item, entering }) => {
                const entry = entries[item.index]!;

                return (
                  <div
                    key={item.key}
                    ref={measureElement}
                    data-index={item.index}
                    data-message-key={item.key}
                    // flow-root 把消息和工具卡的外边距纳入测量，防止相邻行重叠。
                    className="absolute top-0 left-0 flow-root w-full"
                  >
                    <div
                      className={entering ? `flow-root ${styles.messageEnter}` : "flow-root"}
                      onAnimationEnd={
                        entering
                          ? (event) => {
                              if (event.target !== event.currentTarget) return;
                              finishAnimation(entry.key);
                              event.currentTarget.classList.remove(styles.messageEnter);
                            }
                          : undefined
                      }
                    >
                      {renderMessage(entry)}
                    </div>
                  </div>
                );
              })}
            </div>
            <div
              ref={(node) => {
                spacer.current = node;
                if (node) node.style.height = `${currentSpacer.current}px`;
              }}
              aria-hidden="true"
            />
          </>
        )}
      </ScrollAreaPane>
      <div className="relative h-0">
        <AnimatePresence>
          {awayFromBottom ? (
            <motion.div
              key="jump-to-bottom"
              ref={(node) => {
                jumpButton.current = node;
                if (node) node.style.bottom = `${targetInset.current + 8}px`;
              }}
              initial={reducedMotion ? false : { opacity: 0, y: 8, scale: 0.96 }}
              animate={{ opacity: 1, y: 0, scale: 1 }}
              exit={reducedMotion ? { opacity: 0 } : { opacity: 0, y: 6, scale: 0.96 }}
              transition={{ duration: reducedMotion ? 0 : 0.18, ease: pillEase }}
              className={`${styles.jumpButton} absolute right-7 z-30`}
            >
              <Button
                className="rounded-full shadow-sm"
                variant="secondary"
                size="sm"
                onClick={scrollToBottom}
              >
                <ArrowDown className="size-4" />
                {unread ? "有新消息" : "回到最新"}
              </Button>
            </motion.div>
          ) : null}
        </AnimatePresence>
      </div>
    </>
  );
});
