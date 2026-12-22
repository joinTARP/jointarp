import { useReducedMotion } from "motion/react";
import { useEffect, useRef, useState } from "react";

type FrameScheduler = {
  request(callback: (time: number) => void): number;
  cancel(id: number): void;
  now(): number;
};

const browserFrames: FrameScheduler = {
  request: (callback) => requestAnimationFrame(callback),
  cancel: (id) => cancelAnimationFrame(id),
  now: () => performance.now(),
};

const graphemeSegmenter =
  typeof Intl !== "undefined" && "Segmenter" in Intl
    ? new Intl.Segmenter(undefined, { granularity: "grapheme" })
    : undefined;

/** 计算当前位置向前推进一个安全可视化步进后的索引，不拆开字素、链接、图片或资料引用。 */
function nextRevealBoundary(text: string, index: number, holdIncomplete: boolean): number {
  const rest = text.slice(index);
  if (!rest) return index;

  // 完整图片 / Markdown 链接整体步进；若仍在接收 URL 则短暂等待闭合，避免露出原始地址。
  const linkLike = rest.startsWith("![") || rest.startsWith("[");
  if (linkLike) {
    const complete = rest.match(/^!?\[(?:\\.|[^\]\\])*\]\([^)\r\n]*\)/u);
    if (complete) return index + complete[0].length;
    if (holdIncomplete && /^!?\[(?:\\.|[^\]\\])*\]\([^)\r\n]*$/u.test(rest)) return index;
    if (holdIncomplete && rest.startsWith("![") && /^!\[(?:\\.|[^\]\\])*$/u.test(rest))
      return index;
  }

  // 资料双链 [[...]] 整体步进，避免露出半截 [[。
  if (rest.startsWith("[[")) {
    const end = rest.indexOf("]]");
    if (end >= 0) return index + end + 2;
    if (holdIncomplete && !rest.includes("\n")) return index;
  }

  // 连续 Markdown 标记（如 **、~~、`）与紧随的一个字素一起推进，避免单星号闪烁成斜体。
  const prefix = rest.match(/^(?:\*\*|__|~~|`+)/u)?.[0] ?? "";
  const afterPrefix = index + prefix.length;
  if (afterPrefix >= text.length) return holdIncomplete && prefix ? index : text.length;

  const tail = text.slice(afterPrefix);
  if (graphemeSegmenter) {
    const first = graphemeSegmenter.segment(tail)[Symbol.iterator]().next().value;
    return first ? afterPrefix + first.segment.length : text.length;
  }
  const codePoint = tail.codePointAt(0);
  return afterPrefix + (codePoint && codePoint > 0xffff ? 2 : 1);
}

/** 合并约 40ms 内的更新，整批展示已收到的原文，不人为拆开 Markdown 标记。 */
export function frameTextBuffer(
  display: (text: string) => void,
  frames: FrameScheduler = browserFrames,
  initial = "",
) {
  let latest = initial;
  let shown = initial;
  let frame: number | undefined;
  let started = 0;
  const cancel = () => {
    if (frame === undefined) return;
    frames.cancel(frame);
    frame = undefined;
  };
  const tick = (time: number) => {
    frame = undefined;
    if (time - started < 40) {
      frame = frames.request(tick);
      return;
    }
    shown = latest;
    display(shown);
  };
  return {
    push(text: string) {
      // 重试、修订或工具参数改写不能继续播放旧的尾部。
      if (!text.startsWith(latest)) {
        this.flush(text);
        return;
      }
      latest = text;
      if (shown !== latest && frame === undefined) {
        started = frames.now();
        frame = frames.request(tick);
      }
    },
    flush(text: string) {
      cancel();
      latest = shown = text;
      display(text);
    },
    pending: () => shown !== latest,
    dispose: cancel,
  };
}

/**
 * 60fps 自适应流式出字步进器：抹平网络分片抖动，按字素平滑推进，
 * 积压变多时自动提速追赶，绝不拆开字素或 Markdown 链接/双链。
 */
export function streamTextPacer(
  display: (text: string) => void,
  frames: FrameScheduler = browserFrames,
  initial = "",
) {
  let latest = initial;
  let shown = initial;
  let live = false;
  let frame: number | undefined;
  let lastTime: number | undefined;
  let budget = 0;

  const cancel = () => {
    if (frame !== undefined) frames.cancel(frame);
    frame = undefined;
    lastTime = undefined;
    budget = 0;
  };

  const schedule = () => {
    if (frame === undefined && shown !== latest) frame = frames.request(tick);
  };

  const tick = (time: number) => {
    frame = undefined;
    if (shown === latest) {
      lastTime = undefined;
      budget = 0;
      return;
    }
    const firstFrame = lastTime === undefined;
    const dt = firstFrame ? 16 : Math.min(50, Math.max(0, time - lastTime!));
    lastTime = time;
    const backlog = latest.length - shown.length;
    // 基础阅读流速 + 积压比例提速；流结束后略微加快收尾，避免拖沓。
    const rate = (live ? 42 : 72) + backlog * (live ? 5.2 : 8.5);
    budget += (rate * dt) / 1000;
    if (firstFrame && !shown && budget < 1) budget = 1;
    const steps = Math.floor(budget);
    if (steps < 1) {
      frame = frames.request(tick);
      return;
    }
    budget -= steps;
    let cursor = shown.length;
    for (let i = 0; i < steps && cursor < latest.length; i++) {
      const next = nextRevealBoundary(latest, cursor, live);
      if (next === cursor) break;
      cursor = next;
    }
    if (cursor > shown.length) {
      shown = latest.slice(0, cursor);
      display(shown);
    }
    if (shown !== latest) {
      // 若停在未闭合的 Markdown 链接/图片边界，等下一批到达再继续。
      if (cursor === shown.length && nextRevealBoundary(latest, cursor, live) === cursor) {
        lastTime = undefined;
        budget = 0;
        return;
      }
      frame = frames.request(tick);
    } else {
      lastTime = undefined;
      budget = 0;
    }
  };

  return {
    push(text: string, streaming = true) {
      live = streaming;
      // 重试、修订或工具参数改写不能继续播放旧的尾部。
      if (!text.startsWith(latest)) {
        this.flush(text);
        return;
      }
      latest = text;
      schedule();
    },
    flush(text: string) {
      cancel();
      live = false;
      latest = shown = text;
      display(text);
    },
    pending: () => shown !== latest,
    dispose: cancel,
  };
}

/** 历史直接展示；流式按帧平滑推进字素，停止或失败立即显示权威正文。 */
export function useFrameText(text: string, streaming: boolean, immediate = false): string {
  const reducedMotion = useReducedMotion();
  const [displayed, setDisplayed] = useState(text);
  const [pacer] = useState(() => streamTextPacer(setDisplayed, browserFrames, text));
  const wasStreaming = useRef(streaming);
  useEffect(() => {
    if (!immediate && !reducedMotion && (streaming || wasStreaming.current || pacer.pending()))
      pacer.push(text, streaming);
    else pacer.flush(text);
    wasStreaming.current = streaming;
  }, [pacer, text, streaming, immediate, reducedMotion]);
  useEffect(() => () => pacer.dispose(), [pacer]);
  return !immediate && !reducedMotion && text.startsWith(displayed) ? displayed : text;
}
