import { Popover } from "@base-ui/react/popover";
import { AudioLines, Settings, SlidersHorizontal } from "lucide-react";
import { useEffect, useState, type ReactNode } from "react";

import { Button } from "../../components/ui/button";
import { Switch } from "../../components/ui/switch";
import { useSettingsOverlay } from "../../components/useSettingsOverlay";
import { useStreamingOutput } from "../settings/use-streaming-output";
import { SpeechControls } from "../tts/SpeechControls";
import { useSpeech } from "../tts/use-speech";

interface SessionQuickSettingsProps {
  roomId: string;
  isHost: boolean;
  ready: boolean;
  sidebarHidden: boolean;
  roomSettingsOpen: boolean;
  onOpenRoomSettings: () => void;
}

/** 对局内的轻量设置入口，不卸载聊天面板。 */
export function SessionQuickSettings({
  roomId,
  isHost,
  ready,
  sidebarHidden,
  roomSettingsOpen,
  onOpenRoomSettings,
}: SessionQuickSettingsProps) {
  const [open, setOpen] = useState(false);
  const streaming = useStreamingOutput();
  const speech = useSpeech(roomId);
  const { openSettings } = useSettingsOverlay();

  useEffect(() => {
    if (sidebarHidden || roomSettingsOpen) setOpen(false);
  }, [roomSettingsOpen, sidebarHidden]);

  useEffect(() => {
    setOpen(false);
  }, [roomId]);

  return (
    <Popover.Root open={open} onOpenChange={setOpen}>
      <Popover.Trigger
        render={
          <Button
            variant="ghost"
            size="icon"
            className="text-muted-foreground hover:bg-sidebar-accent/60 active:bg-sidebar-accent hover:text-sidebar-accent-foreground h-11 w-full rounded-xl"
            aria-label="快捷设置"
            tooltip="快捷设置"
            disabled={!ready}
          />
        }
      >
        <Settings className="size-5" />
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Positioner side="top" align="end" sideOffset={8} className="z-[70] outline-none">
          <Popover.Popup
            initialFocus={true}
            className="border-border bg-popover text-popover-foreground w-80 max-w-[calc(100vw-1.5rem)] rounded-xl border p-3 text-sm shadow-xl outline-none"
          >
            <Popover.Title className="flex items-center gap-2 px-2 pb-2 text-sm font-medium">
              <SlidersHorizontal className="text-muted-foreground size-4" aria-hidden="true" />
              快捷设置
            </Popover.Title>
            <div className="space-y-1">
              <SettingRow
                id="session-streaming-output"
                label="流式输出"
                description="仅影响本机，回复会边生成边显示。"
                control={
                  <Switch
                    id="session-streaming-output"
                    checked={streaming.enabled}
                    disabled={streaming.disabled}
                    aria-label="流式输出"
                    onCheckedChange={streaming.setEnabled}
                  />
                }
              />
              {streaming.error ? (
                <p role="alert" className="text-destructive px-2 pb-1 text-xs leading-5">
                  {streaming.error}
                </p>
              ) : null}
              {isHost ? (
                <SettingRow
                  id="session-automatic-speech"
                  label="本局自动朗读"
                  description="自动朗读主持人与 AI 队友的新消息。"
                  control={
                    speech.available ? (
                      <SpeechControls
                        owner={roomId}
                        enabled={Boolean(speech.settings.data?.automatic)}
                        pending={speech.automatic.isPending}
                        onToggle={() =>
                          speech.automatic.mutate({
                            roomId,
                            enabled: !speech.settings.data?.automatic,
                          })
                        }
                        error={speech.settings.error ?? speech.room.error ?? speech.automatic.error}
                      />
                    ) : (
                      <span className="text-muted-foreground shrink-0 text-xs">
                        {speech.settings.isPending ? "读取中…" : "需先配置语音"}
                      </span>
                    )
                  }
                />
              ) : null}
            </div>
            <div className="border-border/70 mt-2 border-t pt-2">
              <Button
                type="button"
                variant="ghost"
                className="h-9 w-full justify-start gap-2 px-2 text-sm"
                onClick={() => {
                  setOpen(false);
                  openSettings();
                }}
              >
                <Settings className="text-muted-foreground size-4" aria-hidden="true" />
                应用设置
              </Button>
              {isHost ? (
                <Button
                  type="button"
                  variant="ghost"
                  className="h-9 w-full justify-start gap-2 px-2 text-sm"
                  onClick={() => {
                    setOpen(false);
                    onOpenRoomSettings();
                  }}
                >
                  <AudioLines className="text-muted-foreground size-4" aria-hidden="true" />
                  冒险设置
                </Button>
              ) : null}
            </div>
          </Popover.Popup>
        </Popover.Positioner>
      </Popover.Portal>
    </Popover.Root>
  );
}

function SettingRow({
  id,
  label,
  description,
  control,
}: {
  id: string;
  label: string;
  description: string;
  control: ReactNode;
}) {
  return (
    <div className="flex items-center justify-between gap-3 rounded-lg px-2 py-2">
      <div className="min-w-0">
        <label htmlFor={id} className="block text-sm font-medium">
          {label}
        </label>
        <p className="text-muted-foreground mt-0.5 text-xs leading-5">{description}</p>
      </div>
      <div className="shrink-0">{control}</div>
    </div>
  );
}
