import { os } from "@orpc/server";

import { resolveRouteAccess } from "../shared/route-access";
import { assertHost } from "./game/chat/steering";

/** 按过程声明的访问级别统一校验房主身份；远端入口与转发另由宿主适配层按同一声明裁定。 */
export const requireRouteAccess = os
  .$context<{ isHost?: boolean }>()
  .middleware(({ context, procedure, next }) => {
    if (resolveRouteAccess(procedure) === "host") assertHost(context.isHost === true);
    return next();
  });
