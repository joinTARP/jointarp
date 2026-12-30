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
export const lanRouter = {
  forgetRecent: procedure
    .input(room)
    .handler(({ context, input }) => service(context).forgetRecent(input.roomId)),
  recent: procedure.handler(({ context }) => service(context).recent()),
  removeMember: hostOnly
    .input(room.extend({ playerId: z.string() }))
    .handler(({ context, input }) => service(context).removeMember(input.roomId, input.playerId)),
  onlineProgress: procedure
    .input(z.object({ target: z.string().min(1).max(80) }))
    .handler(({ context, input }) => service(context).online.progress(input.target)),
  onlineHost: procedure
    .input(room)
    .handler(({ context, input }) => service(context).onlineHost(input.roomId)),
  onlineJoin: procedure
    .input(
      z.object({ code: z.string().regex(/^\d{6}$/), expectedRoomId: z.string().uuid().optional() }),
    )
    .handler(({ context, input, signal }) =>
      service(context).online.join(input.code, signal, input.expectedRoomId),
    ),
  cancelOnlineJoin: procedure
    .input(z.object({ code: z.string().regex(/^\d{6}$/) }))
    .handler(({ context, input }) => service(context).online.cancelJoin(input.code)),
  status: procedure
    .input(room)
    .handler(({ context, input }) => service(context).status(input.roomId)),
  watchStatus: procedure.input(room).handler(({ context, input, signal }) => {
    const lan = service(context);
    return (async function* () {
      let wake: (() => void) | undefined;
      let dirty = false;
      let expiryTimer: ReturnType<typeof setTimeout> | undefined;
      const trigger = () => {
        dirty = true;
        const resolve = wake;
        wake = undefined;
        resolve?.();
      };
      const scheduleExpiry = () => {
        if (expiryTimer !== undefined) clearTimeout(expiryTimer);
        expiryTimer = undefined;
        const earliest = lan.nextPendingExpiry(input.roomId);
        if (earliest === null) return;
        const delay = Math.max(1, earliest - Date.now() + 1);
        expiryTimer = setTimeout(trigger, delay);
      };
      const unsubscribe = lan.subscribe(input.roomId, trigger);
      const onAbort = () => trigger();
      signal?.addEventListener("abort", onAbort, { once: true });
      let lastJson = "";
      try {
        while (!signal?.aborted) {
          dirty = false;
          const snapshot = lan.status(input.roomId);
          scheduleExpiry();
          const json = JSON.stringify(snapshot);
          if (json !== lastJson) {
            lastJson = json;
            yield snapshot;
          }
          if (signal?.aborted) break;
          if (!dirty) {
            await new Promise<void>((resolve) => {
              wake = resolve;
            });
          }
        }
      } finally {
        if (expiryTimer !== undefined) clearTimeout(expiryTimer);
        signal?.removeEventListener("abort", onAbort);
        unsubscribe();
      }
    })();
  }),
  host: procedure.input(room).handler(({ context, input }) => service(context).host(input.roomId)),
  stop: procedure.input(room).handler(({ context, input }) => service(context).stop(input.roomId)),
  join: procedure
    .input(z.object({ address: z.string().max(80), expectedRoomId: z.string().uuid().optional() }))
    .handler(({ context, input, signal }) =>
      service(context).join(input.address, signal, input.expectedRoomId),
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
