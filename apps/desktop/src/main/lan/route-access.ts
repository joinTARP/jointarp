import { resolveRouteAccess } from "@jointarp/core/shared/route-access";
import { ORPCError, type AnyProcedure } from "@orpc/server";

/** 转发与房主入口只认明确的 `roomId` 字段。 */
export function inputRoomId(input: unknown): string | undefined {
  if (!input || typeof input !== "object" || !("roomId" in input)) return undefined;
  return typeof input.roomId === "string" ? input.roomId : undefined;
}

/** 房主侧远端入口（内网 WebSocket 与 P2P 数据通道）：只开放声明为 `remote` 且属于本房间的过程。 */
export function assertRemoteAccess(procedure: AnyProcedure, input: unknown, roomId: string) {
  const access = resolveRouteAccess(procedure);
  if (access === "local" || inputRoomId(input) !== roomId)
    throw new ORPCError("FORBIDDEN", { message: "无法访问此房间或操作" });
  if (access === "host") throw new ORPCError("FORBIDDEN", { message: "请由房主操作" });
}
