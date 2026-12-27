import { PageToolbarHeader } from "../../components/StickyPageToolbar";
import { Switch } from "../../components/ui/switch";
import { useStreamingOutput } from "./use-streaming-output";

export function ChatSettingsPanel() {
  const streaming = useStreamingOutput();
  return (
    <>
      <PageToolbarHeader
        widthClassName="max-w-4xl"
        title="聊天"
        description="设置聊天回复在本机的显示方式。"
      />
      <div className="mx-auto w-full max-w-4xl px-9">
        <section className="mt-12 mb-8" aria-labelledby="streaming-output-heading">
          <h2 id="streaming-output-heading" className="text-base font-semibold">
            流式输出
          </h2>
          <div className="border-border bg-card mt-5 flex items-center justify-between gap-6 rounded-xl border p-4">
            <div>
              <label htmlFor="streaming-output" className="text-sm font-medium">
                边生成边显示回复
              </label>
              <p
                id="streaming-output-description"
                className="text-muted-foreground mt-1 text-xs leading-5"
              >
                开启后，主持和 AI
                队友的回复会边生成边显示。关闭时，每条消息生成完再显示。仅影响这台设备，不会写入或同步到冒险。
              </p>
            </div>
            <Switch
              id="streaming-output"
              aria-describedby="streaming-output-description"
              checked={streaming.enabled}
              disabled={streaming.disabled}
              onCheckedChange={streaming.setEnabled}
            />
          </div>
          {streaming.error ? (
            <p className="text-destructive mt-3 text-sm" role="alert">
              {streaming.error}
            </p>
          ) : null}
        </section>
      </div>
    </>
  );
}
