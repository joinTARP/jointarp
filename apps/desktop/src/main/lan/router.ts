import { ORPCError } from "@orpc/server";
import { z } from "zod";

import type { OnlineDiagnosticData, OnlineErrorCode } from "../../shared/online-progress";
import { desktopProcedure } from "../desktop-rpc-context";
import type { DesktopRpcContext } from "../desktop-rpc-context";

function diagnosticData(error: Error): OnlineDiagnosticData | undefined {
  if ("diagnostic" in error && error.diagnostic && typeof error.diagnostic === "object") {
    const value = error.diagnostic as Partial<OnlineDiagnosticData>;
    if (typeof value.code === "string" && typeof value.detail === "string") {
      return { code: value.code as OnlineErrorCode, detail: value.detail };
    }
  }
  const message = error.message;
  if (message.startsWith("联机握手超时；")) return { code: "HANDSHAKE_TIMEOUT", detail: message };
  if (message.startsWith("等待房主协商超时；"))
    return { code: "HOST_NEGOTIATION_TIMEOUT", detail: message };
  if (message.startsWith("协调连接超时（")) return { code: "COORDINATOR_TIMEOUT", detail: message };
  if (message.startsWith("对端连接已断开；")) return { code: "PEER_DISCONNECTED", detail: message };
  return undefined;
}

const procedure = desktopProcedure.use(async ({ next }) => {
  try {
    return await next();
  } catch (error) {
    if (error instanceof ORPCError) throw error;
    const data = error instanceof Error ? diagnosticData(error) : undefined;
    throw new ORPCError("PRECONDITION_FAILED", {
      message: error instanceof Error ? error.message : "内网操作失败",
      ...(data ? { data } : {}),
    });
  }
});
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
  removeMember: procedure
    .input(room.extend({ playerId: z.string() }))
    .handler(({ context, input }) => {
      if (!context.isHost) throw new ORPCError("FORBIDDEN");
      return service(context).removeMember(input.roomId, input.playerId);
    }),
  onlineProgress: procedure
    .input(z.object({ target: z.string().min(1).max(80) }))
    .handler(({ context, input }) => service(context).online.progress(input.target)),
  onlineHost: procedure
    .input(room)
    .handler(({ context, input }) => service(context).online.host(input.roomId)),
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
  decide: procedure
    .input(room.extend({ id: z.string(), approve: z.boolean() }))
    .handler(({ context, input }) =>
      service(context).decide(input.roomId, input.id, input.approve),
    ),
};
