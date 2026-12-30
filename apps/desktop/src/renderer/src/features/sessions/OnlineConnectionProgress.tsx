import { skipToken, useQuery, useQueryClient } from "@tanstack/react-query";
import { cn } from "cn";
import { Check, LoaderCircle } from "lucide-react";
import { useEffect, useState } from "react";

import type { OnlineProgress, OnlineStage } from "../../../../shared/online-progress";
import { desktopRpc } from "../../desktop-rpc";
import { reconnectDelay } from "./game-client";

const labels: Record<OnlineStage, string> = {
  service: "正在联系联机服务…",
  coordinator: "正在连接联机服务…",
  ice: "正在准备网络连接…",
  waiting: "正在联系房主，请稍候…",
  signaling: "已找到房主，正在交换连接信息…",
  connecting: "已联系上房主，正在建立游戏连接…",
  channels: "网络已连通，正在准备传输游戏数据…",
  authenticating: "连接已建立，正在确认你的玩家身份…",
  approval: "已提交加入申请，等待房主同意…申请两分钟内有效。",
  connected: "连接已建立，正在进入房间…",
};

export type ConnectionStepState = "done" | "current" | "upcoming";

export type ConnectionStep = {
  id: string;
  label: string;
  state: ConnectionStepState;
};

const HOST_STEPS = [
  { id: "service", label: "连接服务" },
  { id: "room", label: "准备房间" },
] as const;

const GUEST_STEPS = [
  { id: "service", label: "连接服务" },
  { id: "host", label: "联系房主" },
  { id: "connect", label: "建立连接" },
  { id: "approval", label: "等待同意" },
] as const;

const HOST_STAGE_INDEX: Record<OnlineStage, number> = {
  service: 0,
  coordinator: 0,
  ice: 1,
  waiting: 1,
  signaling: 1,
  connecting: 1,
  channels: 1,
  authenticating: 1,
  approval: 1,
  connected: 1,
};

const GUEST_STAGE_INDEX: Record<OnlineStage, number> = {
  service: 0,
  coordinator: 0,
  ice: 0,
  waiting: 1,
  signaling: 1,
  connecting: 2,
  channels: 2,
  authenticating: 2,
  approval: 3,
  connected: 3,
};

export function resolveConnectionSteps(
  stage: OnlineStage | undefined,
  hosting: boolean,
): ConnectionStep[] {
  const definitions = hosting ? HOST_STEPS : GUEST_STEPS;
  const activeIndex = stage ? (hosting ? HOST_STAGE_INDEX[stage] : GUEST_STAGE_INDEX[stage]) : 0;
  const completed = stage === "connected";
  return definitions.map((step, index) => ({
    id: step.id,
    label: step.label,
    state:
      completed || index < activeIndex ? "done" : index === activeIndex ? "current" : "upcoming",
  }));
}

export function computeElapsedSeconds(startedAt: number, now: number): number {
  return Math.max(0, Math.floor((now - startedAt) / 1000));
}

export function nextElapsedTickDelay(startedAt: number, now: number): number {
  const elapsedMs = now - startedAt;
  if (elapsedMs < 0) return 1000;
  return 1000 - (elapsedMs % 1000) + 20;
}

/** 持续读取主进程推送的进度；推送流中断时退避重连，直到 signal 取消。 */
async function watchProgress(
  target: string,
  signal: AbortSignal,
  onProgress: (progress: OnlineProgress | null) => void,
  onError: (failed: boolean) => void,
) {
  let attempt = 0;
  while (!signal.aborted) {
    try {
      const stream = await desktopRpc.lan.watchProgress({ target }, { signal });
      for await (const next of stream) {
        if (signal.aborted) return;
        attempt = 0;
        onError(false);
        onProgress(next.progress);
      }
    } catch {
      if (signal.aborted) return;
      onError(true);
    }
    await reconnectDelay(signal, Math.min(1000 * 2 ** attempt++, 5000));
  }
}

/** 订阅主进程推送的入房或开房进度并写入查询缓存；推送流中断时退避重连。 */
export function useJoinProgress(target: string) {
  const client = useQueryClient();
  const progress = useQuery<OnlineProgress | null>({
    queryKey: ["online-progress", target],
    queryFn: skipToken,
    gcTime: 0,
  });
  const [error, setError] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    void watchProgress(
      target,
      controller.signal,
      (next) => client.setQueryData(["online-progress", target], next),
      setError,
    );
    return () => controller.abort();
  }, [client, target]);
  return { data: progress.data, error };
}

export function OnlineConnectionProgress({
  target,
  hosting = false,
}: {
  target: string;
  hosting?: boolean;
}) {
  const progress = useJoinProgress(target);
  const startedAt = progress.data?.startedAt;
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (startedAt === undefined) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const tick = () => {
      const current = Date.now();
      setNow(current);
      timer = setTimeout(tick, nextElapsedTickDelay(startedAt, current));
    };
    timer = setTimeout(tick, nextElapsedTickDelay(startedAt, Date.now()));
    return () => {
      if (timer !== undefined) clearTimeout(timer);
    };
  }, [startedAt]);

  const stage = progress.data?.stage;
  const hostReady = hosting && stage === "connected";
  const steps = resolveConnectionSteps(stage, hosting);
  const elapsedSeconds =
    startedAt !== undefined ? computeElapsedSeconds(startedAt, now) : undefined;

  return (
    <div className="space-y-2 text-sm">
      <p role="status" className="flex items-center gap-2">
        {hostReady ? (
          <Check className="size-4 shrink-0" />
        ) : (
          <LoaderCircle className="size-4 shrink-0 animate-spin motion-reduce:animate-none" />
        )}
        {stage ? (hostReady ? "房间已准备好，可以邀请朋友了。" : labels[stage]) : "正在准备连接…"}
      </p>
      <ol
        aria-label="连接进度"
        className={cn("grid gap-1.5 pl-6", hosting ? "grid-cols-2" : "grid-cols-4")}
      >
        {steps.map((step) => (
          <li
            key={step.id}
            aria-current={step.state === "current" ? "step" : undefined}
            data-state={step.state}
            className="min-w-0 space-y-1"
          >
            <span
              aria-hidden="true"
              className={cn(
                "block h-1 rounded-full transition-colors duration-200 motion-reduce:transition-none",
                step.state === "done"
                  ? "bg-primary"
                  : step.state === "current"
                    ? "bg-primary/65 animate-pulse motion-reduce:animate-none"
                    : "bg-border",
              )}
            />
            <span
              className={cn(
                "block truncate text-[11px] leading-tight transition-colors duration-200 motion-reduce:transition-none",
                step.state === "current"
                  ? "text-foreground font-medium"
                  : step.state === "done"
                    ? "text-muted-foreground"
                    : "text-muted-foreground/60",
              )}
            >
              {step.label}
            </span>
          </li>
        ))}
      </ol>
      {elapsedSeconds !== undefined ? (
        <p className="text-muted-foreground pl-6 text-xs tabular-nums">
          已等待 {elapsedSeconds} 秒
        </p>
      ) : null}
      {progress.data?.detail ? (
        <details className="text-muted-foreground pl-6 text-xs">
          <summary className="cursor-pointer">连接详情</summary>
          <p className="pt-2 break-words select-text">{progress.data.detail}</p>
        </details>
      ) : null}
      {progress.error ? (
        <p className="text-muted-foreground pl-6 text-xs">
          暂时无法读取连接进度，仍在等待连接结果。
        </p>
      ) : null}
    </div>
  );
}
