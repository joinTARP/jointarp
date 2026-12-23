import { useMutation, useQuery } from "@tanstack/react-query";
import { FileArchive, Folder, FolderInput, LoaderCircle } from "lucide-react";
import { useState } from "react";

import { Button } from "../../components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "../../components/ui/dialog";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "../../components/ui/tabs";
import { desktopOrpc, desktopRpc, queryClient } from "../../desktop-rpc";

type ImportSource = { kind: "tarp" | "zip" | "folder" };

export function ImportModuleButton({ directory }: { directory?: string }) {
  const [open, setOpen] = useState(false);
  const [sourceKind, setSourceKind] = useState<ImportSource["kind"]>("tarp");
  const [importedName, setImportedName] = useState<string | null>(null);
  const importer = useMutation({
    mutationFn: (source: ImportSource) => desktopRpc.modules.importLocal(source),
    onSuccess: async (module) => {
      if (!module) return;
      setImportedName(module.name);
      await queryClient.invalidateQueries(desktopOrpc.modules.list.queryOptions());
      setOpen(false);
    },
  });
  const importState = useQuery({
    ...desktopOrpc.modules.importState.queryOptions(),
    enabled: importer.isPending,
    staleTime: 0,
    refetchInterval: 250,
  });
  const importing =
    importer.isPending &&
    importState.dataUpdatedAt > importer.submittedAt &&
    importState.data?.status === "running";
  return (
    <div className="flex flex-wrap items-center justify-end gap-3">
      {importedName ? (
        <p role="status" className="text-muted-foreground text-xs">
          已导入「{importedName}」
        </p>
      ) : null}
      <Button
        variant="outline"
        className="h-8 gap-1.5 rounded-lg px-3 text-xs"
        onClick={() => {
          importer.reset();
          setImportedName(null);
          setOpen(true);
        }}
      >
        <FolderInput className="size-3.5" aria-hidden="true" />
        导入模组
      </Button>
      <Dialog
        open={open}
        onOpenChange={(next) => {
          if (!importer.isPending) setOpen(next);
        }}
      >
        <DialogContent
          className="gap-6 rounded-2xl p-6 sm:max-w-md"
          showCloseButton={!importer.isPending}
        >
          <DialogHeader>
            <DialogTitle>导入模组</DialogTitle>
            <DialogDescription>
              选择 .tarp 模组包、ZIP 或文件夹，将模组保存到你的模组库。
            </DialogDescription>
          </DialogHeader>
          <Tabs
            value={sourceKind}
            onValueChange={(value) => {
              if (importer.isPending || !value) return;
              setSourceKind(value as ImportSource["kind"]);
              importer.reset();
            }}
          >
            <TabsList className="w-full" aria-label="模组导入方式">
              <TabsTrigger value="tarp" disabled={importer.isPending}>
                <FileArchive aria-hidden="true" />
                .tarp
              </TabsTrigger>
              <TabsTrigger value="zip" disabled={importer.isPending}>
                <FileArchive aria-hidden="true" />
                ZIP
              </TabsTrigger>
              <TabsTrigger value="folder" disabled={importer.isPending}>
                <Folder aria-hidden="true" />
                文件夹
              </TabsTrigger>
            </TabsList>
            {(["tarp", "zip"] as const).map((kind) => {
              const label = kind === "tarp" ? ".tarp 模组包" : "ZIP 文件";
              return (
                <TabsContent key={kind} value={kind} className="space-y-4 pt-3">
                  <p className="text-muted-foreground text-sm leading-6">
                    {kind === "tarp"
                      ? "选择下载好的 .tarp 模组包。每个版本单独安装。"
                      : "支持直接打包模组内容，或在外层保留模组文件夹。"}
                  </p>
                  <Button
                    className="w-full"
                    disabled={importer.isPending}
                    onClick={() => importer.mutate({ kind })}
                  >
                    {importing ? (
                      <LoaderCircle className="size-4 animate-spin" aria-hidden="true" />
                    ) : (
                      <FileArchive className="size-4" aria-hidden="true" />
                    )}
                    {importing
                      ? "正在导入并校验…"
                      : importer.isPending
                        ? `请选择${label}…`
                        : `选择${label}并导入`}
                  </Button>
                </TabsContent>
              );
            })}
            <TabsContent value="folder" className="space-y-4 pt-3">
              <p className="text-muted-foreground text-sm leading-6">
                选择包含 module.toml 或 module.json 的完整模组文件夹，也可以选择包含 module/
                的仓库目录。应用会复制模组内容到模组库，保留原文件夹。
              </p>
              <Button
                className="w-full"
                disabled={importer.isPending}
                onClick={() => importer.mutate({ kind: "folder" })}
              >
                {importing ? (
                  <LoaderCircle className="size-4 animate-spin" aria-hidden="true" />
                ) : (
                  <Folder className="size-4" aria-hidden="true" />
                )}
                {importing
                  ? "正在导入并校验…"
                  : importer.isPending
                    ? "请选择文件夹…"
                    : "选择文件夹并导入"}
              </Button>
            </TabsContent>
          </Tabs>
          {directory ? (
            <p className="text-muted-foreground text-xs leading-5 break-all">保存到：{directory}</p>
          ) : null}
          {importer.error ? (
            <p role="alert" className="text-destructive text-sm break-words whitespace-pre-wrap">
              {importer.error.message}
            </p>
          ) : null}
        </DialogContent>
      </Dialog>
    </div>
  );
}
