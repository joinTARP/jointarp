import { useMutation } from "@tanstack/react-query";
import { Check, Copy } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import type { OnlineDiagnosticData, OnlineErrorCode } from "../../../../shared/online-progress";
import { Button } from "../../components/ui/button";

export const COPY_FEEDBACK_RESET_MS = 2000;

export type CopyFeedbackTimers = {
  setTimeout: (callback: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimeout: (timer: ReturnType<typeof setTimeout>) => void;
};

export function createCopyFeedbackController(
  onChange: (copied: boolean) => void,
  delayMs = COPY_FEEDBACK_RESET_MS,
  timers: CopyFeedbackTimers = globalThis,
) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let disposed = false;

  const clear = () => {
    if (timer === undefined) return;
    timers.clearTimeout(timer);
    timer = undefined;
  };

  return {
    start() {
      if (disposed) return;
      clear();
      onChange(false);
    },
    succeed() {
      if (disposed) return;
      clear();
      onChange(true);
      timer = timers.setTimeout(() => {
        timer = undefined;
        if (!disposed) onChange(false);
      }, delayMs);
    },
    dispose() {
      disposed = true;
      clear();
    },
  };
}

const diagnosticSummaries: Record<OnlineErrorCode, string> = {
  HANDSHAKE_TIMEOUT: "没能连上对方的电脑，请尝试让一方切换到手机热点后重试。",
  HOST_NEGOTIATION_TIMEOUT: "未收到房主响应，请让房主重新开放房间后再加入。",
  COORDINATOR_TIMEOUT: "连接联机服务超时，请检查网络后重试。",
  PEER_DISCONNECTED: "与对方的连接已断开，请重新加入房间。",
};

function isOnlineErrorCode(code: unknown): code is OnlineErrorCode {
  return typeof code === "string" && code in diagnosticSummaries;
}

function readDiagnostic(error: unknown): OnlineDiagnosticData | undefined {
  if (!error || typeof error !== "object" || !("data" in error)) return undefined;
  const data = (error as { data?: unknown }).data;
  if (!data || typeof data !== "object") return undefined;
  const { code, detail } = data as { code?: unknown; detail?: unknown };
  if (!isOnlineErrorCode(code) || typeof detail !== "string") return undefined;
  return { code, detail };
}

export function ConnectionError({ message, error }: { message: string; error?: unknown }) {
  const diagnostic = readDiagnostic(error);
  const detail = diagnostic?.detail ?? message;
  const [copiedDetail, setCopiedDetail] = useState<string | null>(null);
  const feedbackRef = useRef<ReturnType<typeof createCopyFeedbackController> | null>(null);
  useEffect(() => {
    const controller = createCopyFeedbackController((next) =>
      setCopiedDetail(next ? detail : null),
    );
    feedbackRef.current = controller;
    return () => {
      controller.dispose();
      if (feedbackRef.current === controller) feedbackRef.current = null;
    };
  }, [detail]);
  const copy = useMutation({
    mutationFn: (text: string) => navigator.clipboard.writeText(text),
    onMutate: () => {
      feedbackRef.current?.start();
    },
    onSuccess: (_data, text) => {
      if (text === detail) feedbackRef.current?.succeed();
    },
  });
  const copied = copiedDetail === detail;
  const summary = diagnostic
    ? diagnosticSummaries[diagnostic.code]
    : message.startsWith("联机握手超时；")
      ? diagnosticSummaries.HANDSHAKE_TIMEOUT
      : message.startsWith("等待房主协商超时；")
        ? diagnosticSummaries.HOST_NEGOTIATION_TIMEOUT
        : message.startsWith("协调连接超时（")
          ? diagnosticSummaries.COORDINATOR_TIMEOUT
          : message.startsWith("对端连接已断开；")
            ? diagnosticSummaries.PEER_DISCONNECTED
            : undefined;
  return (
    <div className="space-y-2 text-sm">
      <p role="alert" className="text-destructive break-words">
        {summary ?? message}
      </p>
      {summary ? (
        <details className="text-muted-foreground">
          <summary className="cursor-pointer">诊断详情</summary>
          <div className="space-y-2 pt-2">
            <p className="max-h-40 overflow-auto rounded-md border p-3 text-xs break-words whitespace-pre-wrap select-text">
              {detail.replaceAll("；", "；\n").replaceAll("，", "，\n")}
            </p>
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => copy.mutate(detail)}
              disabled={copy.isPending}
            >
              {copied ? <Check /> : <Copy />}
              {copied ? "已复制" : "复制诊断信息"}
            </Button>
            {copy.error ? (
              <p role="alert" className="text-xs">
                复制失败，请选中详情手动复制。
              </p>
            ) : null}
          </div>
        </details>
      ) : null}
    </div>
  );
}
