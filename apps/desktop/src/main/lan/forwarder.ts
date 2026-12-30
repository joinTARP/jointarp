import { resolveRouteAccess } from "@jointarp/core/shared/route-access";
import { ORPCError } from "@orpc/server";
import type { RPCHandlerOptions } from "@orpc/server/message-port";

import type { DisconnectReason } from "../../shared/online-progress";
import type { DesktopRpcContext } from "../desktop-rpc-context";
import { inputRoomId } from "./route-access";

const DISCONNECT_MESSAGES: Record<DisconnectReason, string> = {
  kicked: "你已被房主移出房间",
  host_closed: "房主已关闭联机",
  network: "房间连接已断开，请重新加入",
};

/**
 * 访客本机按过程声明的访问级别决定：`local` 本机执行，`remote` 转发给远端房主，`host` 对远端房间直接拒绝。
 * 模组资料是例外：过程本身仅本机可用，远端房间的调用改由本地缓存从房主同步访客资源。
 */
export const lanForwarder: NonNullable<
  RPCHandlerOptions<DesktopRpcContext>["clientInterceptors"]
>[number] = ({ context, path, procedure, input, signal, lastEventId, next }) => {
  const access = resolveRouteAccess(procedure);
  const moduleResources = path.join(".") === "sessions.module.resources";
  if (access === "local" && !moduleResources) return next();
  const roomId = inputRoomId(input);
  const remote = roomId ? context.lan?.remote(roomId) : undefined;
  if (!remote || !roomId) return next();
  if (remote.closed) {
    const disconnectReason: DisconnectReason = remote.disconnectReason ?? "network";
    throw new ORPCError("PRECONDITION_FAILED", {
      message: DISCONNECT_MESSAGES[disconnectReason],
      data: { reason: "ROOM_DISCONNECTED", disconnectReason },
    });
  }
  if (access === "host") throw new ORPCError("FORBIDDEN", { message: "此操作仅限房主使用" });
  // 底层连接正在替换；渲染端据此继续退避重试，重连成功后自然续传。
  if (remote.reconnecting)
    throw new ORPCError("PRECONDITION_FAILED", {
      message: "正在重新连接房间…",
      data: { reason: "ROOM_RECONNECTING", attempt: remote.reconnecting.attempt },
    });
  if (moduleResources) return context.lan!.moduleResources(roomId, signal);
  return remote.link.call(path, input, { context: {}, signal, lastEventId });
};
