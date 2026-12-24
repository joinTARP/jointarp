import { useReducedMotion } from "motion/react";
import { memo, useEffect, useState, useSyncExternalStore } from "react";
import type { Components } from "react-markdown";
import { Streamdown } from "streamdown";

import { documentMarkdownPlugins } from "../modules/document-markdown";
import { documentMarkdownComponents } from "../modules/DocumentReferences";
import { rehypeStreamReveal, remarkChatEmphasis } from "./chat-markdown";

import styles from "./ChatPanel.module.css";

const plugins = [remarkChatEmphasis, ...documentMarkdownPlugins];
// 与原渲染器相同：跳过原始 HTML，保留 remark 生成的资料引用属性。
const staticRehypePlugins: [] = [];
// 模块级稳定引用：已完成的旧段落块会被 Streamdown memo 跳过，仅当前流式尾段运行逐字淡入。
const streamingRehypePlugins = [rehypeStreamReveal];
// 结束瞬间保持稳定插件引用，等最后几个字自然淡入完（320ms）且光点收缩后再卸掉内联 span。
const tailSettleMs = 360;
const noopSubscribe = () => () => {};
const typography: Components = {
  p: "p",
  strong: "strong",
  pre: "pre",
  code: "code",
  blockquote: "blockquote",
  h1: "h1",
  h2: "h2",
  h3: "h3",
  h4: "h4",
  h5: "h5",
  h6: "h6",
  ul: "ul",
  ol: "ol",
  li: "li",
};

/**
 * 查找流式长文本中可安全封口的前缀边界（最后一个不在代码围栏、引用或列表延续处的空行）。
 * 已封口段落始终使用静态插件渲染，避免流式每帧重复逐字包裹以及流结束瞬间整篇重解析。
 */
function splitStableMarkdownPrefix(markdown: string): { stable: string; tail: string } {
  if (!markdown.includes("\n\n")) return { stable: "", tail: markdown };
  const lines = markdown.split("\n");
  let fenceChar: string | null = null;
  let fenceLen = 0;
  let offset = 0;
  let lastSafeSplit = -1;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const trimmed = line.trimStart();
    const fenceMatch = /^(`{3,}|~{3,})/.exec(trimmed);
    if (fenceMatch) {
      const marker = fenceMatch[1]!;
      if (fenceChar === null) {
        fenceChar = marker[0]!;
        fenceLen = marker.length;
      } else if (
        marker[0] === fenceChar &&
        marker.length >= fenceLen &&
        trimmed.slice(marker.length).trim() === ""
      ) {
        fenceChar = null;
        fenceLen = 0;
      }
    }
    const lineEnd = offset + line.length;
    if (
      fenceChar === null &&
      line.trim() === "" &&
      i > 0 &&
      i + 1 < lines.length &&
      lines[i + 1]!.trim() !== ""
    ) {
      const nextTrimmed = lines[i + 1]!.trimStart();
      // 避免把连续列表项、引用块或缩进续行从中间切断。
      const continuesContainer =
        nextTrimmed.startsWith(">") ||
        /^([-*+]|\d+[.)])\s/.test(nextTrimmed) ||
        /^ {2,}|\t/.test(lines[i + 1]!);
      if (!continuesContainer) lastSafeSplit = lineEnd + 1;
    }
    offset = lineEnd + 1;
  }
  if (lastSafeSplit <= 0 || lastSafeSplit >= markdown.length) {
    return { stable: "", tail: markdown };
  }
  return {
    stable: markdown.slice(0, lastSafeSplit).trimEnd(),
    tail: markdown.slice(lastSafeSplit),
  };
}

function splitStableBlocks(markdown: string): string[] {
  const blocks: string[] = [];
  let start = 0;
  let fence: string | null = null;
  const lines = markdown.split("\n");
  let offset = 0;
  for (const line of lines) {
    const marker = /^\s*(`{3,}|~{3,})/.exec(line);
    if (marker) {
      if (!fence) fence = marker[1]![0]!;
      else if (marker[1]![0] === fence) fence = null;
    }
    const end = offset + line.length;
    if (!fence && line.trim() === "" && end > start) {
      const block = markdown.slice(start, end).trim();
      if (block) blocks.push(block);
      start = end + 1;
    }
    offset = end + 1;
  }
  const tail = markdown.slice(start).trim();
  if (tail) blocks.push(tail);
  return blocks;
}

const StableMarkdownBlock = memo(function StableMarkdownBlock({
  text,
  components,
}: {
  text: string;
  components: Components;
}) {
  return (
    <Streamdown
      mode="streaming"
      skipHtml
      components={components}
      remarkPlugins={plugins}
      rehypePlugins={staticRehypePlugins}
      parseIncompleteMarkdown={false}
      isAnimating={false}
      controls={false}
    >
      {text}
    </Streamdown>
  );
});

/** 历史和实时消息复用分块结构，结束时平滑收完尾字与光点，避免切换渲染器或重播。 */
export function ChatMarkdown({
  children,
  streaming = false,
  components = documentMarkdownComponents,
}: {
  children: string;
  streaming?: boolean;
  components?: Components;
}) {
  const renderers = { ...typography, ...components };
  const isClient = useSyncExternalStore(
    noopSubscribe,
    () => true,
    () => false,
  );
  const reducedMotion = Boolean(useReducedMotion());
  const [tailActive, setTailActive] = useState(streaming);
  const [everSplit, setEverSplit] = useState(false);
  if (streaming && !tailActive) setTailActive(true);

  useEffect(() => {
    if (streaming) return;
    if (!tailActive) return;
    if (reducedMotion) {
      setTailActive(false);
      return;
    }
    const timer = window.setTimeout(() => setTailActive(false), tailSettleMs);
    return () => window.clearTimeout(timer);
  }, [streaming, tailActive, reducedMotion]);

  const animateTokens = isClient && !reducedMotion && (streaming || tailActive);
  const split =
    animateTokens || everSplit
      ? splitStableMarkdownPrefix(children)
      : { stable: "", tail: children };
  if (animateTokens && split.stable && !everSplit) setEverSplit(true);

  if (split.stable) {
    const stableBlocks = splitStableBlocks(split.stable);
    return (
      <div className="space-y-3">
        {stableBlocks.map((block, index) => (
          <StableMarkdownBlock
            key={`${index}:${block.slice(0, 32)}`}
            text={block}
            components={renderers}
          />
        ))}
        <Streamdown
          mode="streaming"
          skipHtml
          components={renderers}
          remarkPlugins={plugins}
          rehypePlugins={animateTokens ? streamingRehypePlugins : staticRehypePlugins}
          parseIncompleteMarkdown={streaming}
          isAnimating={streaming}
          controls={false}
          className={animateTokens ? `space-y-3 ${styles.streamingMarkdown}` : "space-y-3"}
        >
          {split.tail}
        </Streamdown>
      </div>
    );
  }

  return (
    <Streamdown
      mode="streaming"
      skipHtml
      components={renderers}
      remarkPlugins={plugins}
      rehypePlugins={animateTokens ? streamingRehypePlugins : staticRehypePlugins}
      parseIncompleteMarkdown={streaming}
      isAnimating={streaming}
      controls={false}
      className={animateTokens ? `space-y-3 ${styles.streamingMarkdown}` : "space-y-3"}
    >
      {children}
    </Streamdown>
  );
}
