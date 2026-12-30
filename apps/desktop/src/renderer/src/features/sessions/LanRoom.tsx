import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { cn } from "cn";
import { Check, Copy, Globe, LoaderCircle, Network, TriangleAlert, UserPlus } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import type { DisconnectReason, ReconnectStatus } from "../../../../shared/online-progress";
import { Button } from "../../components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  useDialogSession,
} from "../../components/ui/dialog";
import { Input } from "../../components/ui/input";
import { desktopOrpc, desktopRpc } from "../../desktop-rpc";
import { ConnectionError, createCopyFeedbackController } from "./ConnectionError";
import { reconnectDelay } from "./game-client";
import {
  JoinForm,
  LanJoin,
  OnlinePrivacyNotice,
  RecentJoinedRooms,
  isRoomCode,
  normalizeJoinTarget,
} from "./LanJoin";
import { OnlineConnectionProgress } from "./OnlineConnectionProgress";

export { isRoomCode, LanJoin, normalizeJoinTarget, RecentJoinedRooms };

function getDisconnectCopy(reason?: DisconnectReason | null) {
  if (reason === "kicked") {
    return {
      title: "你已被房主移出房间",
      hint: "如需重新加入，需经房主再次同意。",
    };
  }
  if (reason === "host_closed") {
    return {
      title: "房主已关闭联机",
      hint: "等待房主重新开放后，可凭新的房间码或地址重连。",
    };
  }
  return {
    title: "房间连接已断开",
    hint: "请检查网络后尝试重新连接。",
  };
}

function useNow(active: boolean) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [active]);
  return now;
}

/** 访客自动重连：显示进度，可立即重试或放弃并进入断线提示。 */
function GuestReconnecting({
  roomId,
  reconnect,
  compact = false,
}: {
  roomId: string;
  reconnect: ReconnectStatus | null | undefined;
  compact?: boolean;
}) {
  const client = useQueryClient();
  const queryKey = desktopOrpc.lan.status.queryOptions({ input: { roomId } }).queryKey;
  const action = useMutation({
    mutationFn: (operation: "retry" | "cancel") =>
      operation === "retry"
        ? desktopRpc.lan.retryReconnect({ roomId })
        : desktopRpc.lan.cancelReconnect({ roomId }),
    onSuccess: (value) => client.setQueryData(queryKey, value),
  });
  const waiting = reconnect?.nextAttemptAt ?? null;
  const now = useNow(waiting !== null);
  const seconds = waiting === null ? 0 : Math.max(0, Math.ceil((waiting - now) / 1000));
  const detail =
    waiting === null
      ? `正在进行第 ${reconnect?.attempt || 1} 次尝试…`
      : seconds > 0
        ? `${seconds} 秒后重试`
        : "即将重试…";
  const size = compact ? "xs" : "sm";
  return (
    <div
      role="status"
      className={cn(
        "text-muted-foreground flex flex-wrap items-center gap-2",
        compact
          ? "bg-muted/40 mx-1 mb-3 rounded-lg p-2.5 text-xs"
          : "bg-muted/40 justify-between border-b px-4 py-2.5 text-sm",
      )}
    >
      <div className="flex min-w-0 items-start gap-2">
        <LoaderCircle
          className={cn(
            "mt-0.5 shrink-0 animate-spin motion-reduce:animate-none",
            compact ? "size-3.5" : "size-4",
          )}
        />
        <div className="min-w-0">
          <p className="text-foreground font-medium">正在重新连接…</p>
          <p className="text-xs tabular-nums">网络中断，{detail}</p>
        </div>
      </div>
      <div className="flex shrink-0 items-center gap-1.5">
        <Button
          type="button"
          variant="outline"
          size={size}
          disabled={action.isPending || waiting === null}
          onClick={() => action.mutate("retry")}
        >
          立即重试
        </Button>
        <Button
          type="button"
          variant="ghost"
          size={size}
          disabled={action.isPending}
          onClick={() => action.mutate("cancel")}
        >
          取消
        </Button>
      </div>
    </div>
  );
}

function RoomInvite({ value, online }: { value: string; online: boolean }) {
  const [copiedValue, setCopiedValue] = useState<string | null>(null);
  const feedbackRef = useRef<ReturnType<typeof createCopyFeedbackController> | null>(null);
  useEffect(() => {
    const controller = createCopyFeedbackController((next) => setCopiedValue(next ? value : null));
    feedbackRef.current = controller;
    return () => {
      controller.dispose();
      if (feedbackRef.current === controller) feedbackRef.current = null;
    };
  }, [value]);
  const copy = useMutation({
    mutationFn: (text: string) => navigator.clipboard.writeText(text),
    onMutate: () => {
      feedbackRef.current?.start();
    },
    onSuccess: (_data, text) => {
      if (text === value) feedbackRef.current?.succeed();
    },
  });
  const copied = copiedValue === value;
  return (
    <div className="space-y-3">
      <Input
        aria-label={online ? "房间码" : "内网地址"}
        className={online ? "h-16 text-center font-mono text-3xl tracking-[0.3em]" : "font-mono"}
        value={value}
        readOnly
        onFocus={(event) => event.target.select()}
      />
      <Button className="w-full" onClick={() => copy.mutate(value)} disabled={copy.isPending}>
        {copied ? <Check /> : <Copy />}
        {copied ? "已复制，发给朋友吧" : online ? "复制房间码" : "复制内网地址"}
      </Button>
      {copy.error ? (
        <p role="alert" className="text-destructive text-xs">
          复制失败，请选中上方内容后手动复制。
        </p>
      ) : null}
    </div>
  );
}

async function watchLanStatus(
  client: ReturnType<typeof useQueryClient>,
  roomId: string,
  signal: AbortSignal,
) {
  const queryKey = desktopOrpc.lan.status.queryOptions({ input: { roomId } }).queryKey;

  let attempt = 0;
  while (!signal.aborted) {
    try {
      const stream = await desktopRpc.lan.watchStatus({ roomId }, { signal });
      for await (const next of stream) {
        if (signal.aborted) return;
        attempt = 0;
        client.setQueryData(queryKey, next);
      }
    } catch {
      if (signal.aborted) return;
    }
    if (signal.aborted) return;
    await reconnectDelay(signal, Math.min(1000 * 2 ** attempt++, 5000));
  }
}

function useWatchLanStatus(roomId: string) {
  const client = useQueryClient();
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    void watchLanStatus(client, roomId, signal);
    return () => controller.abort();
  }, [client, roomId]);
}

export function LanRoom({ roomId }: { roomId: string }) {
  const [open, setOpen] = useState(false);
  const [confirmStop, setConfirmStop] = useState(false);
  const query = desktopOrpc.lan.status.queryOptions({ input: { roomId } });
  const status = useQuery(query);
  useWatchLanStatus(roomId);
  const client = useQueryClient();
  const action = useMutation({
    mutationFn: async (
      operation: "host" | "onlineHost" | "stop" | { id: string; approve: boolean },
    ) => {
      if (typeof operation === "object") return desktopRpc.lan.decide({ roomId, ...operation });
      if (operation === "host") return desktopRpc.lan.host({ roomId });
      if (operation === "onlineHost") return desktopRpc.lan.onlineHost({ roomId });
      await desktopRpc.lan.stop({ roomId });
      return desktopRpc.lan.status({ roomId });
    },
    onSuccess: async (value) => {
      await client.cancelQueries({ queryKey: query.queryKey });
      client.setQueryData(query.queryKey, value);
      setConfirmStop(false);
    },
    onError: () => client.invalidateQueries({ queryKey: query.queryKey }),
  });
  if (status.isPending) {
    return <div className="mx-1 mb-3 h-9 shrink-0" aria-hidden="true" />;
  }
  if (status.data?.remote) {
    const disconnected = status.data.connection === "disconnected";
    if (status.data.connection === "reconnecting")
      return <GuestReconnecting roomId={roomId} reconnect={status.data.reconnect} compact />;
    if (!disconnected) {
      return (
        <div className="text-muted-foreground mx-1 mb-3 flex items-center gap-2 px-2 py-1.5 text-xs">
          <span aria-hidden="true" className="size-2 shrink-0 rounded-full bg-emerald-500" />
          <span className="truncate">已加入房间 · 存档保存在房主电脑</span>
        </div>
      );
    }
    const disconnectCopy = getDisconnectCopy(status.data.disconnectReason);
    return (
      <div
        role="alert"
        className="border-destructive/30 bg-destructive/5 text-destructive mx-1 mb-3 space-y-2 rounded-lg border p-2.5 text-xs"
      >
        <div className="flex items-start gap-1.5 font-medium">
          <TriangleAlert className="mt-0.5 size-3.5 shrink-0" />
          <span>{disconnectCopy.title}</span>
        </div>
        <p className="text-destructive/80 leading-relaxed">{disconnectCopy.hint}</p>
        <ReconnectRoom roomId={roomId} className="mt-0 w-full" size="sm" />
      </div>
    );
  }
  const pending = status.data?.pending ?? [];
  const online = status.data?.online;
  const reconnecting = Boolean(online && !online.connected && online.reconnecting);
  const unavailable = Boolean(online && !online.connected && !online.reconnecting);
  const opening =
    action.isPending && (action.variables === "host" || action.variables === "onlineHost");
  const hosting = status.data?.hosting && !opening;
  return (
    <>
      <Button
        variant={pending.length > 0 ? "default" : "outline"}
        className={cn(
          "mx-1 mb-3",
          pending.length === 0 &&
            unavailable &&
            "border-destructive/50 text-destructive hover:bg-destructive/10 hover:text-destructive",
        )}
        onClick={() => {
          if (!action.isPending) action.reset();
          setConfirmStop(false);
          setOpen(true);
        }}
      >
        {pending.length > 0 ? (
          <>
            <Network className="size-4" />
            <span>加入申请</span>
            <span className="bg-primary-foreground/20 text-primary-foreground ml-0.5 inline-flex min-w-5 items-center justify-center rounded-full px-1.5 py-0.5 text-[11px] leading-none font-semibold tabular-nums">
              {pending.length}
            </span>
          </>
        ) : reconnecting ? (
          <>
            <LoaderCircle className="size-4 animate-spin motion-reduce:animate-none" />
            <span>正在重连联机…</span>
          </>
        ) : unavailable ? (
          <>
            <TriangleAlert className="size-4" />
            <span>联机连接异常</span>
          </>
        ) : (
          <>
            <Network className="size-4" />
            <span>{hosting ? "管理联机" : "邀请玩家"}</span>
          </>
        )}
      </Button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{hosting ? "邀请与加入申请" : "邀请朋友一起玩"}</DialogTitle>
            <DialogDescription>
              {hosting
                ? online
                  ? "把房间码发给朋友，对方在首页点击「加入房间」即可申请。"
                  : "把内网地址发给同一局域网的朋友，对方在首页点击「加入房间」即可申请。"
                : "你来保存冒险和主持游戏，朋友无需提前导入模组。"}
            </DialogDescription>
          </DialogHeader>
          {opening && action.variables === "onlineHost" ? (
            <OnlineConnectionProgress target={roomId} hosting />
          ) : null}
          {hosting ? (
            <>
              <section className="space-y-4" aria-label="邀请信息">
                <div className="flex items-center gap-2 text-sm font-medium" role="status">
                  {reconnecting ? (
                    <LoaderCircle className="size-4 shrink-0 animate-spin motion-reduce:animate-none" />
                  ) : unavailable ? (
                    <TriangleAlert className="text-destructive size-4 shrink-0" />
                  ) : online ? (
                    <Globe className="size-4 shrink-0" />
                  ) : (
                    <Network className="size-4 shrink-0" />
                  )}
                  {reconnecting
                    ? "正在重连联机服务…"
                    : unavailable
                      ? "邀请暂不可用"
                      : online
                        ? "互联网房间已开放"
                        : "内网房间已开放"}
                </div>
                {online?.code && (online.connected || online.reconnecting) ? (
                  <RoomInvite key={online.code} value={online.code} online />
                ) : null}
                {reconnecting ? (
                  <p className="text-muted-foreground text-sm" role="status">
                    已连上的玩家不受影响，正在尝试恢复邀请通道…
                  </p>
                ) : null}
                {unavailable && online ? (
                  <div className="space-y-2 text-sm">
                    <ConnectionError message={online.error ?? "联机服务连接已断开"} />
                    <p className="text-muted-foreground">
                      已连上的玩家仍可继续游戏。需要邀请新玩家时，请关闭联机后重新生成房间码。
                    </p>
                  </div>
                ) : null}
                {(status.data?.addresses ?? []).map((address) => (
                  <RoomInvite key={address} value={address} online={false} />
                ))}
                {!online && !status.data?.addresses.length ? (
                  <p role="status" className="text-sm">
                    未找到内网地址，请检查是否已连接 Wi-Fi 或网线。
                  </p>
                ) : null}
              </section>
              <section className="space-y-3 border-t pt-4" aria-label="加入申请">
                <h3 className="flex items-center justify-between text-sm font-medium">
                  加入申请{" "}
                  <span className="text-muted-foreground tabular-nums">{pending.length}</span>
                </h3>
                {pending.length ? (
                  pending.map((request) => (
                    <div key={request.id} className="flex items-center gap-2 py-2">
                      <span className="min-w-0 flex-1 text-sm break-words">{request.nickname}</span>
                      <Button
                        size="sm"
                        variant="outline"
                        disabled={action.isPending}
                        onClick={() => action.mutate({ id: request.id, approve: false })}
                      >
                        拒绝
                      </Button>
                      <Button
                        size="sm"
                        disabled={action.isPending}
                        onClick={() => action.mutate({ id: request.id, approve: true })}
                      >
                        同意加入
                      </Button>
                    </div>
                  ))
                ) : (
                  <p className="text-muted-foreground py-2 text-sm" role="status">
                    等待朋友申请，收到后会在这里显示。
                  </p>
                )}
                <p className="text-muted-foreground text-xs">
                  可以关掉这个窗口继续游戏，有新申请时侧栏会显示数量。
                </p>
              </section>
              <div className="space-y-3 border-t pt-4">
                {confirmStop ? (
                  <div className="space-y-3">
                    <p className="text-sm">
                      关闭联机会断开所有玩家，再次开放后需要重新邀请。冒险和存档会保留。
                    </p>
                    <div className="flex justify-end gap-2">
                      <Button
                        variant="outline"
                        disabled={action.isPending}
                        onClick={() => setConfirmStop(false)}
                      >
                        继续联机
                      </Button>
                      <Button
                        variant="destructive"
                        disabled={action.isPending}
                        onClick={() => action.mutate("stop")}
                      >
                        {action.isPending ? "正在关闭…" : "确认关闭联机"}
                      </Button>
                    </div>
                  </div>
                ) : (
                  <div className="flex items-center justify-between gap-3">
                    <p className="text-muted-foreground text-xs">退出冒险也会断开玩家。</p>
                    <Button
                      variant="ghost"
                      size="sm"
                      disabled={action.isPending}
                      onClick={() => setConfirmStop(true)}
                    >
                      关闭联机
                    </Button>
                  </div>
                )}
              </div>
            </>
          ) : (
            <div className="space-y-4">
              <div className="space-y-4">
                <div className="flex items-start gap-3">
                  <Globe className="mt-0.5 size-5 shrink-0" />
                  <div className="space-y-1">
                    <h3 className="font-medium">用房间码邀请</h3>
                    <p className="text-muted-foreground text-sm">
                      生成六位房间码，发给异地的朋友。每位玩家都需要你同意才能进入。
                    </p>
                  </div>
                </div>
                <OnlinePrivacyNotice />
                <Button
                  className="w-full"
                  disabled={action.isPending || status.isPending || status.isError}
                  onClick={() => action.mutate("onlineHost")}
                >
                  {opening && action.variables === "onlineHost" ? (
                    <LoaderCircle className="animate-spin motion-reduce:animate-none" />
                  ) : (
                    <Globe />
                  )}
                  {opening && action.variables === "onlineHost" ? "正在生成房间码…" : "生成房间码"}
                </Button>
                <p className="text-muted-foreground text-xs">
                  需要联网。跨网段或严格防火墙下可能需要中继，连接会稍慢。
                </p>
              </div>
              <details className="border-t pt-4">
                <summary className="cursor-pointer text-sm font-medium">
                  在同一 Wi-Fi 下？使用内网联机
                </summary>
                <div className="space-y-3 pt-3">
                  <p className="text-muted-foreground text-sm">
                    同一局域网内可以通过地址加入，无需连接互联网。
                  </p>
                  <Button
                    variant="outline"
                    disabled={action.isPending || status.isPending || status.isError}
                    onClick={() => action.mutate("host")}
                  >
                    {opening && action.variables === "host" ? (
                      <LoaderCircle className="animate-spin motion-reduce:animate-none" />
                    ) : (
                      <Network />
                    )}
                    {opening && action.variables === "host" ? "正在开放…" : "开放内网房间"}
                  </Button>
                </div>
              </details>
            </div>
          )}
          {action.error || status.error ? (
            <div className="space-y-2 text-sm">
              <ConnectionError
                message={action.error?.message ?? status.error?.message ?? "联机操作失败"}
                error={action.error ?? status.error}
              />
              {status.error ? (
                <Button variant="outline" onClick={() => void status.refetch()}>
                  重新读取状态
                </Button>
              ) : null}
            </div>
          ) : null}
        </DialogContent>
      </Dialog>
    </>
  );
}

export function RoomLanBanner({
  roomId,
  insetTop = false,
}: {
  roomId: string;
  insetTop?: boolean;
}) {
  const query = desktopOrpc.lan.status.queryOptions({ input: { roomId } });
  const status = useQuery(query);
  const client = useQueryClient();
  const navigate = useNavigate();
  const decide = useMutation({
    mutationFn: (operation: { id: string; approve: boolean }) =>
      desktopRpc.lan.decide({ roomId, ...operation }),
    onSuccess: async (value) => {
      await client.cancelQueries({ queryKey: query.queryKey });
      client.setQueryData(query.queryKey, value);
    },
    onError: () => client.invalidateQueries({ queryKey: query.queryKey }),
  });
  const leave = useMutation({
    mutationFn: async () => {
      await desktopRpc.lan.stop({ roomId }).catch(() => undefined);
      await navigate({ to: "/" });
    },
  });

  const data = status.data;
  if (!data) return null;

  if (data.remote) {
    if (data.connection === "reconnecting")
      return (
        <div className={insetTop ? "border-border/60 mt-12 border-t" : undefined}>
          <GuestReconnecting roomId={roomId} reconnect={data.reconnect} />
        </div>
      );
    if (data.connection !== "disconnected") return null;
    const disconnectCopy = getDisconnectCopy(data.disconnectReason);
    return (
      <div
        role="alert"
        className={`border-destructive/30 bg-destructive/5 text-destructive flex flex-wrap items-center justify-between gap-3 border-b px-4 py-2.5 text-sm ${insetTop ? "mt-12 border-t" : ""}`}
      >
        <div className="flex min-w-0 items-start gap-2">
          <TriangleAlert className="mt-0.5 size-4 shrink-0" />
          <div className="min-w-0">
            <p className="font-medium">{disconnectCopy.title}</p>
            <p className="text-destructive/80 text-xs">{disconnectCopy.hint}</p>
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          <ReconnectRoom roomId={roomId} className="mt-0" size="sm" />
          <Button
            type="button"
            variant="ghost"
            size="sm"
            disabled={leave.isPending}
            onClick={() => leave.mutate()}
          >
            返回首页
          </Button>
        </div>
      </div>
    );
  }

  const pending = data.pending;
  const online = data.online;
  const reconnecting = Boolean(online && !online.connected && online.reconnecting);
  const disconnectedOnline = Boolean(online && !online.connected && !online.reconnecting);

  if (pending.length === 0 && !reconnecting && !disconnectedOnline) return null;

  return (
    <div
      className={`divide-border/60 divide-y border-b text-sm ${insetTop ? "border-border/60 mt-12 border-t" : ""}`}
    >
      {pending.length > 0 ? (
        <div role="status" className="bg-primary/5 flex flex-col gap-2 px-4 py-2.5">
          {pending.length === 1 ? (
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex min-w-0 items-center gap-2">
                <UserPlus className="text-primary size-4 shrink-0" />
                <p className="min-w-0 break-words">
                  <span className="font-medium">{pending[0]!.nickname}</span> 申请加入房间
                </p>
              </div>
              <div className="flex shrink-0 items-center gap-2">
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={decide.isPending}
                  onClick={() => decide.mutate({ id: pending[0]!.id, approve: false })}
                >
                  拒绝
                </Button>
                <Button
                  type="button"
                  size="sm"
                  disabled={decide.isPending}
                  onClick={() => decide.mutate({ id: pending[0]!.id, approve: true })}
                >
                  同意加入
                </Button>
              </div>
            </div>
          ) : (
            <div className="space-y-2">
              <div className="flex items-center gap-2">
                <UserPlus className="text-primary size-4 shrink-0" />
                <p className="min-w-0 break-words">
                  有 <span className="font-medium tabular-nums">{pending.length}</span>{" "}
                  位玩家申请加入房间：{pending.map((item) => item.nickname).join("、")}
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-2 pl-6">
                {pending.map((request) => (
                  <div
                    key={request.id}
                    className="border-border/70 bg-background/80 flex items-center gap-1.5 rounded-full border py-0.5 pr-1 pl-2.5 text-xs"
                  >
                    <span className="max-w-36 truncate font-medium">{request.nickname}</span>
                    <Button
                      type="button"
                      size="xs"
                      variant="ghost"
                      disabled={decide.isPending}
                      onClick={() => decide.mutate({ id: request.id, approve: false })}
                    >
                      拒绝
                    </Button>
                    <Button
                      type="button"
                      size="xs"
                      disabled={decide.isPending}
                      onClick={() => decide.mutate({ id: request.id, approve: true })}
                    >
                      同意
                    </Button>
                  </div>
                ))}
              </div>
            </div>
          )}
          {decide.error ? (
            <p role="alert" className="text-destructive text-xs">
              处理申请失败：{decide.error.message}
            </p>
          ) : null}
        </div>
      ) : null}
      {reconnecting ? (
        <div
          role="status"
          className="bg-muted/40 text-muted-foreground flex items-center gap-2 px-4 py-2 text-xs"
        >
          <LoaderCircle className="size-3.5 shrink-0 animate-spin motion-reduce:animate-none" />
          <span>正在重连联机服务，已连上的玩家不受影响…</span>
        </div>
      ) : null}
      {disconnectedOnline ? (
        <div
          role="alert"
          className="bg-destructive/5 text-destructive flex items-start gap-2 px-4 py-2 text-xs"
        >
          <TriangleAlert className="mt-0.5 size-3.5 shrink-0" />
          <span>
            联机邀请通道已断开，已连上的玩家仍可继续游戏；如需邀请新玩家请在左侧「联机连接异常」中重新开启。
          </span>
        </div>
      ) : null}
    </div>
  );
}

export function ReconnectRoom({
  roomId,
  className = "mt-2",
  size = "default",
}: {
  roomId: string;
  className?: string;
  size?: "default" | "sm" | "xs" | "lg";
}) {
  const [open, setOpen] = useState(false);
  const session = useDialogSession(open);
  const recent = useQuery(desktopOrpc.lan.recent.queryOptions());
  const record = recent.data?.find((item) => item.roomId === roomId);
  return (
    <>
      <Button variant="outline" size={size} className={className} onClick={() => setOpen(true)}>
        重新连接
      </Button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>重新连接房间</DialogTitle>
            <DialogDescription>
              使用上次的连接信息重连；房间码或地址已变更时，可以直接更新。
            </DialogDescription>
          </DialogHeader>
          {recent.isPending ? (
            <div
              role="status"
              className="text-muted-foreground flex min-h-[124px] items-center text-sm"
            >
              正在读取连接记录…
            </div>
          ) : recent.error ? (
            <div role="alert" className="text-destructive flex items-center gap-2 text-sm">
              <span>{recent.error.message}</span>
              <Button type="button" variant="ghost" size="sm" onClick={() => void recent.refetch()}>
                重试
              </Button>
            </div>
          ) : (
            <JoinForm
              key={session}
              target={record?.target}
              roomId={roomId}
              onConnected={() => setOpen(false)}
            />
          )}
        </DialogContent>
      </Dialog>
    </>
  );
}
