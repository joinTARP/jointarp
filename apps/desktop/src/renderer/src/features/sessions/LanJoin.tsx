import { privacyPolicyUrl } from "@shared/brand";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { Globe, Network, Trash2 } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";

import { Button } from "../../components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  useDialogSession,
  useRetainedDialogValue,
} from "../../components/ui/dialog";
import { Input } from "../../components/ui/input";
import { desktopOrpc, desktopRpc } from "../../desktop-rpc";
import { ConnectionError } from "./ConnectionError";
import { OnlineConnectionProgress, useJoinProgress } from "./OnlineConnectionProgress";

export function normalizeJoinTarget(raw: string): string {
  const trimmed = raw.trim();
  const compact = trimmed.replace(/[\s-]+/g, "");
  return /^\d{6}$/.test(compact) ? compact : trimmed;
}

export function isRoomCode(target: string): boolean {
  return /^\d{6}$/.test(normalizeJoinTarget(target));
}

export function OnlinePrivacyNotice() {
  return (
    <p className="text-muted-foreground text-xs leading-relaxed">
      互联网联机会连接协调服务及第三方网络连接服务，并与其他玩家交换网络地址。
      游戏数据会传给房主和获准加入的玩家。详情见
      <a href={privacyPolicyUrl} className="underline underline-offset-4">
        《隐私政策》
      </a>
      。
    </p>
  );
}

export function LanJoin({ className }: { className?: string }) {
  const [open, setOpen] = useState(false);
  const session = useDialogSession(open);
  return (
    <>
      <Button variant="outline" className={className} onClick={() => setOpen(true)}>
        <Network className="size-4" />
        加入房间
      </Button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>加入房间</DialogTitle>
            <DialogDescription>
              输入房主提供的六位房间码，或同一局域网内的房间地址。
            </DialogDescription>
          </DialogHeader>
          <JoinForm key={session} />
        </DialogContent>
      </Dialog>
    </>
  );
}

function cancelJoin(target: string) {
  const cancelled = isRoomCode(target)
    ? desktopRpc.lan.cancelOnlineJoin({ code: target })
    : desktopRpc.lan.cancelJoin({ address: target });
  void cancelled.catch(() => undefined);
}

export function JoinForm({
  target = "",
  roomId,
  onConnected,
}: {
  target?: string;
  roomId?: string;
  onConnected?: () => void;
}) {
  const [address, setAddress] = useState(target);
  const [submitted, setSubmitted] = useState("");
  const id = useId();
  const navigate = useNavigate();
  const client = useQueryClient();
  const onConnectedRef = useRef(onConnected);
  useEffect(() => {
    onConnectedRef.current = onConnected;
  }, [onConnected]);
  const join = useQuery({
    queryKey: ["lan-join", submitted, roomId],
    queryFn: async ({ signal }) => {
      const result = isRoomCode(submitted)
        ? await desktopRpc.lan.onlineJoin({ code: submitted, expectedRoomId: roomId }, { signal })
        : await desktopRpc.lan.join({ address: submitted, expectedRoomId: roomId }, { signal });
      if (roomId && result.roomId !== roomId) {
        if (result.status === "approved") await desktopRpc.lan.stop({ roomId: result.roomId });
        throw new Error("该连接信息属于另一个房间，请输入原房间的新房间码");
      }
      return result;
    },
    // 主进程在同一连接上等待房主审批，一次调用即得到同意、拒绝或过期结果。
    enabled: Boolean(submitted),
    retry: false,
    staleTime: 0,
    gcTime: 0,
  });
  useEffect(() => {
    if (join.data?.status !== "approved") return;
    const connectedRoomId = join.data.roomId;
    client.setQueryData(
      desktopOrpc.lan.status.queryOptions({ input: { roomId: connectedRoomId } }).queryKey,
      {
        remote: true,
        connection: "connected",
        disconnectReason: null,
        reconnect: null,
        syncProgress: null,
        hosting: false,
        online: null,
        addresses: [],
        pending: [],
      },
    );
    void client.invalidateQueries({ queryKey: desktopOrpc.lan.recent.queryOptions().queryKey });
    reconnectJoinedRoom(connectedRoomId);
    onConnectedRef.current?.();
    void navigate({ to: "/game/$roomId", params: { roomId: connectedRoomId } });
  }, [join.data, client, navigate]);
  useEffect(() => {
    if (!submitted) return;
    return () => cancelJoin(submitted);
  }, [submitted]);
  const waiting = Boolean(submitted) && !join.error && join.data?.status !== "rejected";
  return (
    <form
      className="space-y-4"
      onSubmit={(event) => {
        event.preventDefault();
        const next = normalizeJoinTarget(address);
        if (!next) return;
        if (submitted === next) void join.refetch();
        else setSubmitted(next);
      }}
    >
      <label htmlFor={id} className="block space-y-2 text-sm">
        <span>房间码或内网地址</span>
        <Input
          id={id}
          autoFocus
          value={address}
          onChange={(event) => {
            setAddress(event.target.value);
            if (submitted && (join.error || join.data?.status === "rejected")) setSubmitted("");
          }}
          placeholder="六位房间码 / 192.168.1.10:8765"
          autoComplete="off"
          spellCheck={false}
          disabled={waiting}
          required
        />
      </label>
      {waiting && isRoomCode(submitted) ? (
        <OnlineConnectionProgress target={submitted} />
      ) : waiting ? (
        <LanJoinProgress target={submitted} />
      ) : null}
      {join.error ? (
        <ConnectionError key={join.error.message} message={join.error.message} error={join.error} />
      ) : null}
      {join.data?.status === "rejected" ? (
        <p role="alert" className="text-destructive text-sm">
          房主拒绝了本次申请。
        </p>
      ) : null}
      {isRoomCode(address) && !waiting ? <OnlinePrivacyNotice /> : null}
      <div className="flex gap-2">
        <Button type="submit" disabled={!normalizeJoinTarget(address) || waiting}>
          {roomId ? "重新连接" : "申请加入"}
        </Button>
        {waiting ? (
          <Button
            type="button"
            variant="outline"
            onClick={() => {
              cancelJoin(submitted);
              setSubmitted("");
            }}
          >
            取消申请
          </Button>
        ) : null}
      </div>
    </form>
  );
}

function LanJoinProgress({ target }: { target: string }) {
  const progress = useJoinProgress(target);
  return (
    <p role="status" className="text-muted-foreground text-sm">
      {progress.data?.stage === "approval" ? "等待房主同意…申请两分钟内有效。" : "正在连接…"}
    </p>
  );
}

export function RecentJoinedRooms() {
  const recent = useQuery(desktopOrpc.lan.recent.queryOptions());
  const [selected, setSelected] = useState<{ roomId: string; name: string; target: string }>();
  const [removing, setRemoving] = useState<{ roomId: string; name: string; target: string }>();
  const selectedOpen = Boolean(selected);
  const [activeSelected, clearSelected] = useRetainedDialogValue(selected, selectedOpen);
  const selectedSession = useDialogSession(selectedOpen);
  const removingOpen = Boolean(removing);
  const [activeRemoving, clearRemoving] = useRetainedDialogValue(removing, removingOpen);
  const forget = useMutation({
    mutationFn: (roomId: string) => desktopRpc.lan.forgetRecent({ roomId }),
    onSuccess: async () => {
      setRemoving(undefined);
      await recent.refetch();
    },
  });
  if (!recent.data?.length && !recent.error) return null;
  return (
    <section aria-label="加入过的房间" className="mb-10">
      <div className="mb-3 flex items-baseline gap-2">
        <h2 className="text-[15px] font-semibold tracking-tight">加入过的房间</h2>
        {recent.data?.length ? (
          <span className="text-muted-foreground text-xs tabular-nums">{recent.data.length}</span>
        ) : null}
      </div>
      {recent.error ? (
        <div role="alert" className="text-destructive mb-3 flex items-center gap-2 text-sm">
          <span>{recent.error.message}</span>
          <Button type="button" variant="ghost" size="sm" onClick={() => void recent.refetch()}>
            重试
          </Button>
        </div>
      ) : null}
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-3">
        {recent.data?.map((room) => (
          <div
            key={room.roomId}
            className="group border-border/60 bg-card/60 hover:border-border hover:bg-accent/40 relative flex min-w-0 items-center gap-3 rounded-xl border p-3 transition-colors"
          >
            <div
              aria-hidden="true"
              className="bg-muted text-muted-foreground grid size-10 shrink-0 place-items-center rounded-lg"
            >
              {isRoomCode(room.target) ? (
                <Globe className="size-4" />
              ) : (
                <Network className="size-4" />
              )}
            </div>
            <div className="min-w-0 flex-1">
              <h3 className="truncate text-sm font-medium">
                <button
                  type="button"
                  onClick={() => setSelected(room)}
                  className="focus-visible:after:outline-ring text-left after:absolute after:inset-0 after:rounded-xl focus-visible:outline-none focus-visible:after:outline-2 focus-visible:after:-outline-offset-2"
                >
                  {room.name}
                </button>
              </h3>
              <p className="text-muted-foreground mt-0.5 truncate text-xs">
                上次加入 {new Date(room.joinedAt).toLocaleDateString()} · 点击重连
              </p>
            </div>
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              className="text-muted-foreground hover:text-destructive relative z-10 shrink-0 opacity-100 transition-opacity group-focus-within:opacity-100 group-hover:opacity-100 focus-visible:opacity-100 sm:opacity-0"
              disabled={forget.isPending}
              onClick={() => {
                forget.reset();
                setRemoving(room);
              }}
              aria-label={`移除「${room.name}」的本机记录`}
              tooltip="移除记录"
            >
              <Trash2 className="size-3.5" />
            </Button>
          </div>
        ))}
      </div>
      <Dialog
        open={selectedOpen}
        onOpenChange={(open) => {
          if (!open) setSelected(undefined);
        }}
        onOpenChangeComplete={(open) => {
          if (!open) clearSelected();
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{activeSelected?.name}</DialogTitle>
            <DialogDescription>
              连接上次加入的房间，连接信息失效时可输入新的房间码或内网地址。
            </DialogDescription>
          </DialogHeader>
          {activeSelected ? (
            <JoinForm
              key={`${activeSelected.roomId}:${selectedSession}`}
              target={activeSelected.target}
              roomId={activeSelected.roomId}
            />
          ) : null}
        </DialogContent>
      </Dialog>
      <Dialog
        open={removingOpen}
        onOpenChange={(open) => {
          if (!open && !forget.isPending) setRemoving(undefined);
        }}
        onOpenChangeComplete={(open) => {
          if (!open) {
            clearRemoving();
            forget.reset();
          }
        }}
      >
        <DialogContent showCloseButton={!forget.isPending}>
          <DialogHeader>
            <DialogTitle>移除这条房间记录？</DialogTitle>
            <DialogDescription>
              {activeRemoving
                ? `「${activeRemoving.name}」：移除后将同时清理本机缓存的模组文件，不影响房主存档；下次仍可凭房间码加入。`
                : ""}
            </DialogDescription>
          </DialogHeader>
          {forget.error ? (
            <p role="alert" className="text-destructive text-sm">
              移除失败：{forget.error.message}
            </p>
          ) : null}
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              disabled={forget.isPending}
              onClick={() => setRemoving(undefined)}
            >
              取消
            </Button>
            <Button
              type="button"
              variant="destructive"
              disabled={!activeRemoving || forget.isPending}
              onClick={() => removing && forget.mutate(removing.roomId)}
            >
              {forget.isPending ? "正在移除…" : "确认移除"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </section>
  );
}

function reconnectJoinedRoom(connectedRoomId: string) {
  void Promise.all([import("./room-connection"), import("./local-room-module")]).then(
    ([{ roomConnection }, { localRoomModuleLoader }]) => {
      roomConnection(desktopRpc.game, connectedRoomId, localRoomModuleLoader).reconnect();
    },
  );
}
