import type { AgentRun } from "@jointarp/core/shared/game";
import { useQuery } from "@tanstack/react-query";
import { Brain, ChevronRight, Wrench } from "lucide-react";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import { useEffect, useId, useRef, useState } from "react";

import { Button } from "../../components/ui/button";
import { ScrollAreaPane } from "../../components/ui/scroll-area";
import { desktopOrpc, desktopRpc } from "../../desktop-rpc";

const accordionEase = [0.22, 1, 0.36, 1] as const;
/** 运行事件触发的刷新最短间隔。 */
const RUN_REFRESH_MIN_MS = 500;
/**
 * 推理增量不产生房间事件，仍需兜底轮询。本机读取开销小保留 700 ms；
 * 远端房间每次读取都经加密通道拉取全量细节，放宽到 3 秒，工具调用与消息边界由运行事件即时刷新。
 */
const LOCAL_POLL_MS = 700;
const REMOTE_POLL_MS = 3000;

export function AgentDetails({ run }: { run: AgentRun }) {
  const [open, setOpen] = useState(false);
  const contentId = useId();
  const reducedMotion = Boolean(useReducedMotion());
  const running = run.status === "running";
  const [mountedWhileRunning] = useState(running);
  const lan = useQuery(desktopOrpc.lan.status.queryOptions({ input: { roomId: run.roomId } }));
  const remote = lan.data?.remote === true;
  const details = useQuery({
    // 结束状态重新读取 Pi 会话，补齐最后一批事件。
    queryKey: ["agent-details", run.roomId, run.id, run.status],
    queryFn: () => desktopRpc.sessions.details({ roomId: run.roomId, messageId: run.id }),
    enabled: Boolean(run.attemptId || run.pi),
    staleTime: running ? 0 : Infinity,
    // 状态切换时保留已读取的详情，避免结束生成时入口闪烁。
    placeholderData: (previous) => previous,
    refetchInterval: running ? (remote ? REMOTE_POLL_MS : LOCAL_POLL_MS) : false,
  });
  // 房间推送的运行快照变化（新消息、首次工具调用、用量）时刷新细节，按最短间隔合并。
  const { refetch, dataUpdatedAt } = details;
  const updatedAt = useRef(dataUpdatedAt);
  useEffect(() => {
    updatedAt.current = dataUpdatedAt;
  }, [dataUpdatedAt]);
  const seenRun = useRef(run);
  useEffect(() => {
    if (seenRun.current === run) return;
    seenRun.current = run;
    if (!running || !(run.attemptId || run.pi)) return;
    const wait = Math.max(0, updatedAt.current + RUN_REFRESH_MIN_MS - Date.now());
    const timer = setTimeout(() => void refetch(), wait);
    return () => clearTimeout(timer);
  }, [run, running, refetch]);
  const entries = details.data?.filter((detail) => detail.text.trim());
  // 先读取记录再决定是否呈现；空推理块和旧记录不显示入口或占位说明。
  if (!entries?.length) return null;
  const latest = entries.at(-1);
  // 仅在正在调用具体工具时透出工具名；纯思考态不重复展示「正在思考」和第二个呼吸点。
  const runningTool =
    running && latest?.kind === "tool" && latest.status === "running" ? latest.text : undefined;
  const animateMount = mountedWhileRunning && !reducedMotion;

  return (
    <motion.div
      initial={animateMount ? { opacity: 0, height: 0 } : false}
      animate={{ opacity: 1, height: "auto" }}
      transition={{ duration: animateMount ? 0.2 : 0, ease: accordionEase }}
      className="text-muted-foreground mb-1.5 max-w-full min-w-0 overflow-hidden text-xs"
    >
      <button
        type="button"
        aria-expanded={open}
        aria-controls={contentId}
        onClick={() => setOpen((value) => !value)}
        className="text-muted-foreground hover:text-foreground focus-visible:outline-ring flex max-w-full min-w-0 items-center gap-1.5 rounded py-1 text-left transition-colors duration-150 focus-visible:outline-1 focus-visible:outline-offset-2 motion-reduce:transition-none"
      >
        <ChevronRight
          className={`size-3.5 shrink-0 transition-transform duration-200 ease-[cubic-bezier(0.22,1,0.36,1)] motion-reduce:transition-none ${open ? "rotate-90" : ""}`}
        />
        <span className="shrink-0">推理与执行细节</span>
        {runningTool ? (
          <span className="text-muted-foreground/75 truncate">· {runningTool}</span>
        ) : !running ? (
          <span className="text-muted-foreground/65 shrink-0 tabular-nums">
            · {entries.length} 步
          </span>
        ) : null}
      </button>
      <AnimatePresence initial={false}>
        {open ? (
          <motion.div
            id={contentId}
            initial={reducedMotion ? false : { opacity: 0, height: 0 }}
            animate={{ opacity: 1, height: "auto" }}
            exit={reducedMotion ? { opacity: 0 } : { opacity: 0, height: 0 }}
            transition={{ duration: reducedMotion ? 0 : 0.22, ease: accordionEase }}
            className="overflow-hidden"
          >
            <ScrollAreaPane
              className="border-border mt-1.5 max-h-72 w-full max-w-full border-l"
              viewportClassName="max-h-72 overscroll-contain pr-3 pb-1 pl-4"
              viewportProps={{ style: { overflowX: "hidden" } }}
              contentClassName="w-full min-w-0! max-w-full space-y-4 [overflow-wrap:anywhere]"
              scrollbarVisibility="interaction"
            >
              {details.error ? (
                <p role="alert">
                  无法读取细节。
                  <Button size="sm" variant="ghost" onClick={() => void details.refetch()}>
                    重试
                  </Button>
                </p>
              ) : null}
              {entries.map((detail) => (
                <div key={detail.id} className="max-w-full min-w-0">
                  <div className="flex min-w-0 items-start gap-2 text-[11px]">
                    {detail.kind === "thinking" ? (
                      <Brain className="size-3.5 shrink-0" />
                    ) : (
                      <Wrench className="size-3.5 shrink-0" />
                    )}
                    <span className="min-w-0">
                      {detail.kind === "thinking" ? "模型推理" : detail.text}
                    </span>
                    <span
                      className={`shrink-0 ${detail.status === "failed" ? "text-destructive" : "opacity-70"}`}
                    >
                      {detail.status === "running"
                        ? running
                          ? "进行中"
                          : "已结束"
                        : detail.status === "failed"
                          ? "未完成"
                          : "已完成"}
                    </span>
                  </div>
                  {detail.kind === "thinking" && detail.text ? (
                    <p className="mt-2 text-xs leading-6 whitespace-pre-wrap">{detail.text}</p>
                  ) : null}
                  {detail.kind === "tool" && detail.arguments ? (
                    <ToolText label="参数">{detail.arguments}</ToolText>
                  ) : null}
                  {detail.kind === "tool" && detail.result ? (
                    <ToolText label="返回">{detail.result}</ToolText>
                  ) : null}
                  {detail.kind === "tool" && detail.error ? (
                    <p
                      role="alert"
                      className="text-destructive mt-2 text-xs leading-6 whitespace-pre-wrap"
                    >
                      {detail.error}
                    </p>
                  ) : null}
                </div>
              ))}
            </ScrollAreaPane>
          </motion.div>
        ) : null}
      </AnimatePresence>
    </motion.div>
  );
}

function ToolText({ label, children }: { label: string; children: string }) {
  return (
    <div className="mt-2 max-w-full min-w-0">
      <p className="text-[11px] opacity-70">{label}</p>
      <pre className="bg-muted mt-1 max-w-full rounded-md p-2 font-mono text-[11px] leading-5 whitespace-pre-wrap">
        {children}
      </pre>
    </div>
  );
}
