import { useMutation, useQuery } from "@tanstack/react-query";
import { useNavigate, useRouterState } from "@tanstack/react-router";
import { useEffect, useRef, useState } from "react";

import { Button } from "../../components/ui/button";
import { desktopOrpc, desktopRpc, queryClient } from "../../desktop-rpc";

export function ModuleImportNotice() {
  const pathname = useRouterState({ select: (state) => state.location.pathname });
  const reference = pathname.startsWith("/reference/");
  const navigate = useNavigate();
  const inGame = pathname.startsWith("/game/");
  const query = useQuery({
    ...desktopOrpc.modules.importState.queryOptions(),
    enabled: !reference,
    refetchInterval: (current) => {
      const status = current.state.data?.status;
      if (status && status !== "idle") return 1000;
      return inGame ? 10_000 : 3000;
    },
  });
  const state = query.data;
  const handled = useRef(0);
  const [dismissedBusy, setDismissedBusy] = useState("");
  const action = useMutation({
    mutationFn: async (run: () => Promise<unknown>) => {
      await run();
      await query.refetch();
    },
  });
  useEffect(() => {
    if (reference || state?.status !== "success" || !state.result || handled.current === state.id)
      return;
    handled.current = state.id;
    void queryClient.invalidateQueries({ queryKey: desktopOrpc.modules.key() });
    if (!pathname.startsWith("/game/"))
      void navigate({ to: "/module", search: { path: state.result.path } });
  }, [state, pathname, reference, navigate]);
  if (reference) return null;
  const showToast = Boolean(state && state.status !== "idle" && state.status !== "selecting");
  const busyKey = state ? `${state.id}:${state.busyNotice}` : "";
  const busy = Boolean(state?.busyNotice) && dismissedBusy !== busyKey;
  const run = (task: () => Promise<unknown>) => action.mutate(task);
  return (
    <>
      {showToast && state ? (
        <aside
          aria-label="模组导入"
          role="status"
          className="border-border bg-background fixed right-5 bottom-5 z-50 w-80 max-w-[calc(100vw-40px)] rounded-xl border p-4 shadow-lg"
        >
          <p className="text-sm font-medium">
            {state.status === "running"
              ? state.canRetry
                ? "正在下载并校验模组…"
                : "正在导入并校验模组…"
              : state.status === "success"
                ? `已导入「${state.result?.name}」`
                : "导入失败"}
          </p>
          {state.source ? (
            <p className="text-muted-foreground mt-2 text-xs break-all">{state.source}</p>
          ) : null}
          {state.status === "error" ? (
            <p role="alert" className="text-destructive mt-2 text-xs whitespace-pre-wrap">
              {state.message}
            </p>
          ) : null}
          {busy ? (
            <div className="mt-2 text-xs">
              <p>当前任务处理期间收到的新请求未受理，请重新点击导入。</p>
              <Button size="xs" variant="ghost" onClick={() => setDismissedBusy(busyKey)}>
                知道了
              </Button>
            </div>
          ) : null}
          {action.error ? (
            <p role="alert" className="text-destructive mt-2 text-xs">
              {action.error.message}
            </p>
          ) : null}
          {state.status === "success" || state.status === "error" ? (
            <div className="mt-3 flex gap-2">
              {state.result ? (
                <Button
                  size="sm"
                  onClick={() =>
                    void navigate({ to: "/module", search: { path: state.result!.path } })
                  }
                >
                  打开模组
                </Button>
              ) : null}
              {state.status === "error" && state.canRetry ? (
                <Button
                  size="sm"
                  disabled={action.isPending}
                  onClick={() => run(() => desktopRpc.modules.retryImport({ id: state.id }))}
                >
                  重试
                </Button>
              ) : null}
              <Button
                size="sm"
                variant="ghost"
                disabled={action.isPending}
                onClick={() => run(() => desktopRpc.modules.dismissImport({ id: state.id }))}
              >
                关闭
              </Button>
            </div>
          ) : null}
        </aside>
      ) : null}
    </>
  );
}
