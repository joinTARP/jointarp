import { os, ORPCError } from "@orpc/server";
import { z } from "zod";

import type { OnlineDiagnosticData } from "../../shared/online-progress";
import { hostProcedure, localProcedure } from "../desktop-rpc-context";
import type { DesktopRpcContext } from "../desktop-rpc-context";
import { OnlineError } from "../online/online-error";

const lanErrors = os.$context<DesktopRpcContext>().middleware(async ({ next }) => {
  try {
    return await next();
  } catch (error) {
    if (error instanceof ORPCError) throw error;
    const data: OnlineDiagnosticData | undefined =
      error instanceof OnlineError ? { code: error.code, detail: error.detail } : undefined;
    throw new ORPCError("PRECONDITION_FAILED", {
      message: error instanceof Error ? error.message : "内网操作失败",
      ...(data ? { data } : {}),
    });
  }
});

// 联机控制面只作用于本机的房间服务，不向远端转发；移除成员仅限房主。
const procedure = localProcedure.use(lanErrors);
const hostOnly = hostProcedure.use(lanErrors);
const room = z.object({ roomId: z.string().uuid() });
function service(context: DesktopRpcContext) {
  if (!context.lan) throw new Error("内网联机尚未初始化");
  return context.lan;
}
/** 把“变化通知 + 当前快照”转成事件流：首个快照立即发送，内容不变不重复推送，两次推送至少间隔 `minIntervalMs`。 */
async function* watch<T>(options: {
  subscribe: (listener: () => void) => () => void;
  snapshot: () => T;
  nextWakeAt?: () => number | null;
  minIntervalMs?: number;
  signal?: AbortSignal;
}): AsyncGenerator<T, void, unknown> {
  const { signal, minIntervalMs = 0 } = options;
  let wake: (() => void) | undefined;
  let dirty = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const trigger = () => {
    dirty = true;
    const resolve = wake;
    wake = undefined;
    resolve?.();
  };
  // 合并间隔内的变化只记为 dirty，间隔结束后读取一次最新快照；取消时立即结束。
  const pause = (milliseconds: number) =>
    new Promise<void>((resolve) => {
      const done = () => {
        signal?.removeEventListener("abort", done);
        resolve();
      };
      timer = setTimeout(done, milliseconds);
      signal?.addEventListener("abort", done, { once: true });
    });
  const unsubscribe = options.subscribe(trigger);
  signal?.addEventListener("abort", trigger, { once: true });
  let last = "";
  let sentAt = Number.NEGATIVE_INFINITY;
  try {
    while (!signal?.aborted) {
      dirty = false;
      const value = options.snapshot();
      const json = JSON.stringify(value);
      if (json !== last) {
        last = json;
        sentAt = Date.now();
        yield value;
      }
      if (signal?.aborted) break;
      if (!dirty) {
        const at = options.nextWakeAt?.() ?? null;
        await new Promise<void>((resolve) => {
          wake = resolve;
          if (at !== null) timer = setTimeout(trigger, Math.max(1, at - Date.now() + 1));
        });
        clearTimeout(timer);
      }
      const gap = sentAt + minIntervalMs - Date.now();
      if (gap > 0 && !signal?.aborted) {
        await pause(gap);
        clearTimeout(timer);
      }
    }
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", trigger);
    unsubscribe();
  }
}

export const lanRouter = {
  forgetRecent: procedure
    .input(room)
    .handler(({ context, input }) => service(context).forgetRecent(input.roomId)),
  recent: procedure.handler(({ context }) => service(context).recent()),
  removeMember: hostOnly
    .input(room.extend({ playerId: z.string() }))
    .handler(({ context, input }) => service(context).removeMember(input.roomId, input.playerId)),
  onlineHost: procedure
    .input(room)
    .handler(({ context, input }) => service(context).onlineHost(input.roomId)),
  onlineJoin: procedure
    .input(
      z.object({ code: z.string().regex(/^\d{6}$/), expectedRoomId: z.string().uuid().optional() }),
    )
    .handler(({ context, input, signal }) =>
      service(context).online.join(input.code, signal, input.expectedRoomId, true),
    ),
  cancelOnlineJoin: procedure
    .input(z.object({ code: z.string().regex(/^\d{6}$/) }))
    .handler(({ context, input }) => service(context).online.cancelJoin(input.code)),
  status: procedure
    .input(room)
    .handler(({ context, input }) => service(context).status(input.roomId)),
  watchStatus: procedure.input(room).handler(({ context, input, signal }) => {
    const lan = service(context);
    return watch({
      subscribe: (listener) => lan.subscribe(input.roomId, listener),
      snapshot: () => lan.status(input.roomId),
      // 待审批申请到期时没有事件，按最早期限主动刷新一次。
      nextWakeAt: () => lan.nextPendingExpiry(input.roomId),
      signal,
    });
  }),
  /** 入房或开房进度；候选计数等渐变指标至多每 250 ms 推送一次。 */
  watchProgress: procedure
    .input(z.object({ target: z.string().min(1).max(80) }))
    .handler(({ context, input, signal }) => {
      const lan = service(context);
      return watch({
        subscribe: (listener) => lan.subscribeProgress(listener),
        snapshot: () => ({ progress: lan.progress(input.target) }),
        minIntervalMs: 250,
        signal,
      });
    }),
  host: procedure.input(room).handler(({ context, input }) => service(context).host(input.roomId)),
  stop: procedure.input(room).handler(({ context, input }) => service(context).stop(input.roomId)),
  join: procedure
    .input(z.object({ address: z.string().max(80), expectedRoomId: z.string().uuid().optional() }))
    .handler(({ context, input, signal }) =>
      service(context).join(input.address, signal, input.expectedRoomId, true),
    ),
  retryReconnect: procedure
    .input(room)
    .handler(({ context, input }) => service(context).retryReconnect(input.roomId)),
  cancelReconnect: procedure
    .input(room)
    .handler(({ context, input }) => service(context).cancelReconnect(input.roomId)),
  cancelJoin: procedure
    .input(z.object({ address: z.string().max(80) }))
    .handler(({ context, input }) => service(context).cancelJoin(input.address)),
  decide: procedure
    .input(room.extend({ id: z.string(), approve: z.boolean() }))
    .handler(({ context, input }) =>
      service(context).decide(input.roomId, input.id, input.approve),
    ),
};
