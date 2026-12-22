import type { ReactNode } from "react";

import {
  ScrollArea,
  ScrollAreaContent,
  ScrollAreaScrollbar,
  ScrollAreaThumb,
  ScrollAreaViewport,
} from "../../components/ui/scroll-area";
import { ModuleNavigation, type ModuleNavGroup } from "./ModuleNavigation";

interface ModuleWorkspaceProps {
  readonly modulePath?: string;
  readonly groups?: readonly ModuleNavGroup[];
  readonly searchQuery?: string;
  readonly activeId?: string | null;
  readonly pending?: boolean;
  readonly onSearchChange?: (value: string) => void;
  readonly children: ReactNode;
}

export function ModuleContent({ children }: { readonly children: ReactNode }) {
  return (
    <div className="min-h-0 min-w-0 flex-1">
      <ScrollArea className="h-full">
        <ScrollAreaViewport>
          <ScrollAreaContent>
            <div className="pt-3 pb-16">{children}</div>
          </ScrollAreaContent>
        </ScrollAreaViewport>
        <ScrollAreaScrollbar>
          <ScrollAreaThumb />
        </ScrollAreaScrollbar>
      </ScrollArea>
    </div>
  );
}

/** 模组库页面：窗口拖拽条、模组库侧栏和正文滚动区。 */
export function ModuleWorkspace({
  modulePath,
  groups = [],
  searchQuery = "",
  activeId = null,
  pending = false,
  onSearchChange,
  children,
}: ModuleWorkspaceProps) {
  return (
    <main className="bg-background text-foreground relative flex h-full min-h-0 w-full overflow-hidden">
      <div
        className="absolute inset-x-0 top-0 z-50 h-12 [-webkit-app-region:drag]"
        aria-hidden="true"
      />
      <ModuleNavigation
        modulePath={modulePath}
        groups={groups}
        searchQuery={searchQuery}
        activeId={activeId}
        pending={pending}
        onSearchChange={onSearchChange ?? (() => undefined)}
      />
      <ModuleContent>{children}</ModuleContent>
    </main>
  );
}

export function ModulePagePending() {
  return (
    <ModuleWorkspace pending>
      <div className="mx-auto w-full max-w-5xl px-9 pt-12">
        <div className="bg-muted/60 h-8 w-36 rounded-md" aria-hidden="true" />
        <div className="bg-muted/40 mt-2.5 h-4 w-24 rounded-md" aria-hidden="true" />
        <div
          className="mt-10 grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-4"
          aria-hidden="true"
        >
          {Array.from({ length: 4 }, (_, index) => (
            <div
              key={index}
              className="border-border/60 bg-card flex min-h-36 flex-col justify-between rounded-xl border p-4"
            >
              <div className="bg-muted/60 h-4 w-2/3 rounded" />
              <div className="space-y-2">
                <div className="bg-muted/40 h-3 w-full rounded" />
                <div className="bg-muted/40 h-3 w-4/5 rounded" />
              </div>
            </div>
          ))}
        </div>
      </div>
    </ModuleWorkspace>
  );
}
