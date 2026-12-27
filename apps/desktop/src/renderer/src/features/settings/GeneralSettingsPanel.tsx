import { privacyPolicyUrl } from "@shared/brand";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { FolderOpen } from "lucide-react";

import { PageToolbarHeader } from "../../components/StickyPageToolbar";
import { Button } from "../../components/ui/button";
import { Switch } from "../../components/ui/switch";
import { configChannel, desktopOrpc } from "../../desktop-rpc";
import { AppUpdateSettings } from "./AppUpdateSettings";
import { PlayerSettings } from "./PlayerSettings";
interface GeneralSettingsPanelProps {
  readonly modulesPath: string | null;
  readonly busy: boolean;
  readonly isDefaultPath: boolean;
  readonly error: string | null;
  readonly onPick: () => void;
  readonly onReset: () => void;
}
export function GeneralSettingsPanel({
  modulesPath,
  busy,
  isDefaultPath,
  error,
  onPick,
  onReset,
}: GeneralSettingsPanelProps) {
  return (
    <>
      <PageToolbarHeader
        widthClassName="max-w-4xl"
        title="常规"
        description="设置玩家昵称、聊天显示和模组保存位置。"
      />
      <div className="mx-auto w-full max-w-4xl px-9">
        <PlayerSettings />
        <ChatSettings />
        <section className="mt-12" aria-labelledby="modules-path-heading">
          <div>
            <h2 id="modules-path-heading" className="text-base font-semibold">
              模组保存路径
            </h2>
            <p className="text-muted-foreground mt-1 text-sm">
              默认在系统「文档」目录下的 tarp/modules。首页会列出该目录里的模组。
            </p>
          </div>
          <div className="border-border bg-card mt-5 rounded-xl border p-4">
            <div className="flex items-start gap-3">
              <div className="bg-accent text-ring grid size-10 shrink-0 place-items-center rounded-lg">
                <FolderOpen className="size-4" strokeWidth={1.7} aria-hidden="true" />
              </div>
              <p className="min-w-0 flex-1 pt-2 font-mono text-sm break-all">
                {modulesPath ?? "正在读取…"}
              </p>
            </div>
            <div className="mt-4 flex flex-wrap gap-2">
              <Button className="[-webkit-app-region:no-drag]" disabled={busy} onClick={onPick}>
                选择文件夹
              </Button>
              <Button
                className="[-webkit-app-region:no-drag]"
                disabled={busy || isDefaultPath}
                variant="outline"
                onClick={onReset}
              >
                恢复默认
              </Button>
            </div>
          </div>
          {error ? (
            <p className="text-destructive mt-3 text-sm" role="alert">
              {error}
            </p>
          ) : null}
        </section>
        <AppUpdateSettings />
        <section className="mt-12 mb-8" aria-labelledby="privacy-heading">
          <h2 id="privacy-heading" className="text-base font-semibold">
            隐私
          </h2>
          <p className="text-muted-foreground mt-2 text-sm">
            了解本机数据、联机和第三方服务如何处理你的信息。
            <a href={privacyPolicyUrl} className="text-foreground underline underline-offset-4">
              阅读隐私政策
            </a>
          </p>
        </section>
      </div>
    </>
  );
}

function ChatSettings() {
  const client = useQueryClient();
  const config = useQuery(desktopOrpc.config.get.queryOptions());
  const save = useMutation(
    desktopOrpc.config.update.mutationOptions({
      onSuccess(next) {
        client.setQueryData(desktopOrpc.config.get.queryOptions().queryKey, next);
        configChannel.postMessage("updated");
      },
    }),
  );
  const error = save.error ?? config.error;
  return (
    <section className="mt-12" aria-labelledby="chat-settings-heading">
      <h2 id="chat-settings-heading" className="text-base font-semibold">
        聊天
      </h2>
      <div className="border-border bg-card mt-5 flex items-center justify-between gap-6 rounded-xl border p-4">
        <div>
          <label htmlFor="streaming-output" className="text-sm font-medium">
            流式输出
          </label>
          <p
            id="streaming-output-description"
            className="text-muted-foreground mt-1 text-xs leading-5"
          >
            开启后，主持和 AI 队友的回复会边生成边显示。关闭时，每条消息生成完再显示。仅影响本机。
          </p>
        </div>
        <Switch
          id="streaming-output"
          aria-describedby="streaming-output-description"
          checked={config.data?.streamingOutput ?? false}
          disabled={!config.data || save.isPending}
          onCheckedChange={(streamingOutput) => save.mutate({ streamingOutput })}
        />
      </div>
      {error && (
        <p className="text-destructive mt-3 text-sm" role="alert">
          {error.message}
        </p>
      )}
    </section>
  );
}
