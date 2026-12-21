import { Dialog as DialogPrimitive } from "@base-ui/react/dialog";
import { lazy, Suspense, useEffect } from "react";

import { AutosaveScope } from "../features/settings/AutosaveScope";
import { Dialog, DialogPortal, DialogTitle } from "./ui/dialog";
import { useSettingsOverlay } from "./useSettingsOverlay";

const SettingsPage = lazy(() => import("../features/settings/SettingsPage"));

export function SettingsLayer() {
  const { isOpen, openSettings, closeSettings } = useSettingsOverlay();
  useEffect(() => window.desktopEvents?.onOpenSettings(openSettings), [openSettings]);

  return (
    <Dialog
      open={isOpen}
      onOpenChange={(open) => {
        if (!open) closeSettings();
      }}
    >
      <DialogPortal>
        <DialogPrimitive.Popup className="bg-background text-foreground fixed inset-0 z-[100] flex h-dvh w-dvw outline-none">
          <DialogTitle className="sr-only">设置</DialogTitle>
          <AutosaveScope active={isOpen}>
            <Suspense
              fallback={
                <p role="status" className="m-auto">
                  正在加载设置…
                </p>
              }
            >
              <SettingsPage />
            </Suspense>
          </AutosaveScope>
        </DialogPrimitive.Popup>
      </DialogPortal>
    </Dialog>
  );
}
