import type { EnsureQueryDataOptions, QueryKey } from "@tanstack/react-query";
import {
  createHashHistory,
  createRootRoute,
  createRoute,
  createRouter,
  lazyRouteComponent,
  Outlet,
  redirect,
} from "@tanstack/react-router";

import { AppShell } from "./components/AppShell";
import { AppUpdateNotice } from "./components/AppUpdateNotice";
import { SettingsLayer } from "./components/SettingsLayer";
import { desktopOrpc, queryClient } from "./desktop-rpc";
import { HomePage, ModuleLibraryPage } from "./features/modules/HomePage";
import { HomeCatalogSkeleton } from "./features/modules/ModuleCardList";
import { ModuleImportNotice } from "./features/modules/ModuleImportNotice";
import { ModulePagePending } from "./features/modules/ModuleWorkspace";
import { HistorySkeleton } from "./features/sessions/HistoryAdventureList";
import { HistoryPage } from "./features/sessions/HistoryPage";

/** 已有缓存时直接放行路由并在后台刷新，避免切页重新触发全页占位。 */
function loadQueryWithCache<TQueryFnData, TError, TData, TQueryKey extends QueryKey>(
  options: EnsureQueryDataOptions<TQueryFnData, TError, TData, TQueryKey>,
  preload: boolean,
) {
  if (preload) return queryClient.ensureQueryData(options);
  if (queryClient.getQueryData(options.queryKey) !== undefined) {
    void queryClient.prefetchQuery({ ...options, staleTime: 0 });
    return;
  }
  return queryClient.ensureQueryData({ ...options, staleTime: 0 });
}

interface RootSearch {
  readonly overlay?: "settings";
}

function RootLayout() {
  return (
    <>
      <Outlet />
      <SettingsLayer />
      <AppUpdateNotice />
      <ModuleImportNotice />
    </>
  );
}

const rootRoute = createRootRoute({
  validateSearch: (search: Record<string, unknown>): RootSearch => ({
    overlay: search.overlay === "settings" ? "settings" : undefined,
  }),
  component: RootLayout,
});

const appRoute = createRoute({
  getParentRoute: () => rootRoute,
  id: "app",
  component: AppShell,
});

const homeRoute = createRoute({
  getParentRoute: () => appRoute,
  path: "/",
  loader: ({ preload }) => loadQueryWithCache(desktopOrpc.modules.list.queryOptions(), preload),
  pendingComponent: HomeCatalogSkeleton,
  component: HomePage,
});

const moduleLibraryRoute = createRoute({
  getParentRoute: () => appRoute,
  path: "/modules",
  loader: ({ preload }) => loadQueryWithCache(desktopOrpc.modules.list.queryOptions(), preload),
  pendingComponent: HomeCatalogSkeleton,
  component: ModuleLibraryPage,
});

const historyRoute = createRoute({
  getParentRoute: () => appRoute,
  path: "/history",
  loader: ({ preload }) => loadQueryWithCache(desktopOrpc.sessions.list.queryOptions(), preload),
  pendingComponent: HistorySkeleton,
  component: HistoryPage,
});

interface ModuleSearch {
  readonly path: string;
  readonly type?: string;
  readonly page?: "types" | "prelude" | "starts" | "creation" | "maps";
  readonly define?: string;
  readonly reading?: string;
}

const moduleRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/module",
  validateSearch: (search: Record<string, unknown>): ModuleSearch => {
    if (typeof search.path !== "string" || search.path.trim().length === 0) {
      throw redirect({ to: "/", replace: true });
    }
    return {
      path: search.path,
      type: typeof search.type === "string" && search.type.length > 0 ? search.type : undefined,
      page:
        search.page === "types" ||
        search.page === "prelude" ||
        search.page === "starts" ||
        search.page === "creation" ||
        search.page === "maps"
          ? search.page
          : undefined,
      define:
        typeof search.define === "string" && search.define.length > 0 ? search.define : undefined,
      reading:
        typeof search.reading === "string" && search.reading.length > 0
          ? search.reading
          : undefined,
    };
  },
  loaderDeps: ({ search }) => ({ path: search.path }),
  loader: ({ deps, preload }) =>
    loadQueryWithCache(
      desktopOrpc.modules.load.queryOptions({ input: { path: deps.path } }),
      preload,
    ),
  pendingComponent: ModulePagePending,
  component: lazyRouteComponent(() => import("./features/modules/ModulePage"), "ModulePage"),
});

const settingsRedirectRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/settings",
  beforeLoad: () => {
    throw redirect({
      to: "/",
      search: { overlay: "settings" },
      replace: true,
    });
  },
});

const referenceRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/reference/$roomId",
  component: lazyRouteComponent(
    () => import("./features/sessions/ModuleReferencePage"),
    "ModuleReferencePage",
  ),
});

const gameRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/game/$roomId",
  component: lazyRouteComponent(() => import("./features/sessions/GamePage"), "GamePage"),
});
const roomSettingsRoute = createRoute({
  getParentRoute: () => gameRoute,
  path: "settings",
  component: lazyRouteComponent(
    () => import("./features/sessions/RoomSettingsPage"),
    "RoomSettingsPage",
  ),
});

const routeTree = rootRoute.addChildren([
  appRoute.addChildren([homeRoute, moduleLibraryRoute, historyRoute]),
  moduleRoute,
  referenceRoute,
  gameRoute.addChildren([roomSettingsRoute]),
  settingsRedirectRoute,
]);

export const router = createRouter({
  routeTree,
  history: createHashHistory(),
  defaultPreload: "intent",
  defaultPreloadStaleTime: 0,
  defaultPendingMs: 250,
  defaultPendingMinMs: 150,
});

declare module "@tanstack/react-router" {
  interface Register {
    router: typeof router;
  }
}
