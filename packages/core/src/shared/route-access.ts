import { defineMeta, type Meta } from "@orpc/contract";

/**
 * 路由访问级别：
 * - `local`：仅本机，访客本机不转发，远端连接不可调用；
 * - `remote`：房间成员可用，访客本机按 `roomId` 转发至房主，房主对远端开放；
 * - `host`：仅房主，访客本机对远端房间直接拒绝，远端连接不可调用，本机调用要求 `isHost`。
 *
 * 未声明的过程按 `local` 处理。
 */
export type RouteAccess = "local" | "remote" | "host";

const [accessMeta, readAccessMeta] = defineMeta("access", (incoming: RouteAccess) => incoming);

export const routeAccess = accessMeta;

type MetaCarrier = { readonly "~orpc": { meta: Meta } };

/** 读取显式声明的访问级别，未声明时返回 `undefined`。 */
export function declaredRouteAccess(procedure: MetaCarrier): RouteAccess | undefined {
  return readAccessMeta(procedure);
}

export function resolveRouteAccess(procedure: MetaCarrier): RouteAccess {
  return declaredRouteAccess(procedure) ?? "local";
}
