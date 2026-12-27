import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";

import { configChannel, desktopOrpc } from "../../desktop-rpc";

export function useAppPreferences() {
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
  return {
    config: config.data,
    disabled: !config.data || save.isPending,
    save: save.mutate,
    error: (save.error ?? config.error)?.message,
  };
}

export function useStreamingOutput() {
  const { config, disabled, save, error } = useAppPreferences();
  return {
    enabled: config?.streamingOutput ?? false,
    disabled,
    setEnabled: (streamingOutput: boolean) => save({ streamingOutput }),
    error,
  };
}
