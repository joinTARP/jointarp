import { createORPCClient } from "@orpc/client";
import { RPCLink } from "@orpc/client/message-port";
import type { RouterClient } from "@orpc/server";
import { createTanstackQueryUtils } from "@orpc/tanstack-query";
import { QueryClient } from "@tanstack/react-query";

import type { DesktopRouter } from "../../main/desktop-rpc";
import { nativePort } from "./native-bridge";

const link = new RPCLink({
  port: nativePort,
});

export const desktopRpc: RouterClient<DesktopRouter> = createORPCClient(link);
export const desktopOrpc = createTanstackQueryUtils(desktopRpc);

export const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      staleTime: 60_000,
      gcTime: 5 * 60_000,
      refetchOnWindowFocus: false,
      retry: 1,
    },
  },
});

// 当前窗口直接更新缓存，其余窗口收到通知后重新读取本机配置。
export const configChannel = new BroadcastChannel("tarp-app-config");
configChannel.onmessage = () =>
  void queryClient.invalidateQueries(desktopOrpc.config.get.queryOptions());
window.addEventListener("unload", () => configChannel.close(), { once: true });
