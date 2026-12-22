import { useReducedMotion } from "motion/react";
import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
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
  const renderers = useMemo(() => ({ ...typography, ...components }), [components]);
  const isClient = useSyncExternalStore(
    noopSubscribe,
    () => true,
    () => false,
  );
  const reducedMotion = Boolean(useReducedMotion());
  const [tailActive, setTailActive] = useState(streaming);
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
