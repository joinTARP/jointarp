import { mkdir } from "node:fs/promises";

import { mapConfigSchema } from "@jointarp/module/map";
import { loadDocumentTypes } from "@jointarp/module/node/document-types";
import { loadModuleLibraryDocuments } from "@jointarp/module/node/module-documents";
import { loadModuleMapEntries } from "@jointarp/module/node/module-maps";
import { loadModuleMetadata } from "@jointarp/module/node/module-metadata";
import { loadModulePages } from "@jointarp/module/node/module-pages";
import { ORPCError } from "@orpc/server";
import type { ModulesDirectory, OpenModuleLibraryResult } from "@shared/desktop-api";
import { z } from "zod";

import { mapEditSchema } from "../../shared/map-vertex";
import {
  assertAbsolutePath,
  readAppConfig,
  resolveDefaultModulesPath,
  resolveModulesPath,
  updateAppConfig,
} from "../config/app-config";
import { desktopProcedure as procedure } from "../desktop-rpc-context";
import { allowDocumentMediaRoots } from "../media-path";
import { documentsPath, showPathPicker } from "../native-dialog";
import { importLocalModule } from "./import-local-module";
import { importModulePackage } from "./import-package";
import { listModules } from "./list-modules";
import { createMap, openMapEdit, saveMapEdit } from "./map-editor";

export async function readModulesDirectory(configFilePath: string): Promise<ModulesDirectory> {
  const documentsDir = documentsPath();
  const config = await readAppConfig(configFilePath);
  return {
    path: resolveModulesPath(config, { documentsDir }),
    defaultPath: resolveDefaultModulesPath(documentsDir),
  };
}

async function persistModulesPath(configFilePath: string, path: string): Promise<ModulesDirectory> {
  const absolute = assertAbsolutePath(path);
  await mkdir(absolute, { recursive: true });
  await updateAppConfig(configFilePath, { modulesPath: absolute });
  return readModulesDirectory(configFilePath);
}

async function loadLibraryFromPath(path: string): Promise<OpenModuleLibraryResult> {
  try {
    const documentTypes = await loadDocumentTypes(path);
    allowDocumentMediaRoots(`module:${path}`, [path]);
    const metadata = await loadModuleMetadata(path);
    const documents = await loadModuleLibraryDocuments(path, documentTypes);
    const pages = await loadModulePages(path, metadata.pages);
    return { status: "success", path, metadata, documentTypes, documents, pages };
  } catch (error) {
    return {
      status: "error",
      message: error instanceof Error ? error.message : String(error),
    };
  }
}

const editFile = z.strictObject({ path: z.string().min(1), file: z.string().min(1) });
export const moduleRouter = {
  createMap: procedure.input(editFile.extend({ config: mapConfigSchema })).handler(({ input }) => {
    try {
      return createMap(assertAbsolutePath(input.path), input.file, input.config);
    } catch (error) {
      throw new ORPCError("BAD_REQUEST", {
        message: error instanceof Error ? error.message : "新建地图失败",
      });
    }
  }),
  openMapEdit: procedure
    .input(editFile)
    .handler(({ input }) => openMapEdit(assertAbsolutePath(input.path), input.file)),
  saveMapEdit: procedure
    .input(
      editFile.extend({
        revision: z.string().length(64),
        edits: z.array(mapEditSchema).min(1).max(10000),
      }),
    )
    .handler(({ input }) => {
      try {
        saveMapEdit(assertAbsolutePath(input.path), input.file, input.revision, input.edits);
      } catch (error) {
        throw new ORPCError("BAD_REQUEST", {
          message: error instanceof Error ? error.message : "地图保存失败",
        });
      }
    }),
  maps: procedure
    .input(z.object({ path: z.string().min(1) }))
    .handler(({ input }) => loadModuleMapEntries(assertAbsolutePath(input.path))),
  importState: procedure.handler(({ context }) => context.moduleImports.get()),
  retryImport: procedure
    .input(z.object({ id: z.number().int() }))
    .handler(({ context, input }) => context.moduleImports.retry(input.id)),
  dismissImport: procedure
    .input(z.object({ id: z.number().int() }))
    .handler(({ context, input }) => context.moduleImports.dismiss(input.id)),
  importLocal: procedure
    .input(z.object({ kind: z.enum(["tarp", "zip", "folder"]) }))
    .handler(async ({ context, input }) => {
      const label = { tarp: ".tarp 模组包", zip: "ZIP 文件", folder: "本地文件夹" }[input.kind];
      try {
        return await context.moduleImports.local(
          label,
          async () => {
            const selection = await showPathPicker({
              title: `选择${label}`,
              properties: [input.kind === "folder" ? "openDirectory" : "openFile"],
              ...(input.kind === "folder"
                ? {}
                : { filters: [{ name: label, extensions: [input.kind] }] }),
            });
            return selection.canceled ? null : (selection.filePaths[0] ?? null);
          },
          (directory, path) =>
            input.kind === "tarp"
              ? importModulePackage(directory, path)
              : importLocalModule(directory, path, input.kind),
        );
      } catch (error) {
        throw new ORPCError("BAD_REQUEST", {
          message: error instanceof Error ? error.message : "导入模组失败，请重试。",
        });
      }
    }),
  getDirectory: procedure.handler(({ context }) => readModulesDirectory(context.configFilePath)),
  pickPath: procedure.handler(async ({ context }) => {
    try {
      const current = await readModulesDirectory(context.configFilePath);
      await mkdir(current.path, { recursive: true });
      const selection = await showPathPicker({
        title: "选择模组保存路径",
        defaultPath: current.path,
        properties: ["openDirectory", "createDirectory"],
      });
      if (selection.canceled || !selection.filePaths[0]) return { status: "cancelled" as const };
      const next = await persistModulesPath(context.configFilePath, selection.filePaths[0]);
      return { status: "success" as const, path: next.path };
    } catch (error) {
      return {
        status: "error" as const,
        message: error instanceof Error ? error.message : String(error),
      };
    }
  }),
  resetPath: procedure.handler(({ context }) => {
    const defaultPath = resolveDefaultModulesPath(documentsPath());
    return persistModulesPath(context.configFilePath, defaultPath);
  }),
  list: procedure.handler(async ({ context }) => {
    try {
      const modules = await readModulesDirectory(context.configFilePath);
      return {
        status: "success" as const,
        directory: modules.path,
        modules: await listModules(modules.path),
      };
    } catch (error) {
      return {
        status: "error" as const,
        message: error instanceof Error ? error.message : String(error),
      };
    }
  }),
  load: procedure.input(z.object({ path: z.string().min(1) })).handler(async ({ input }) => {
    try {
      return await loadLibraryFromPath(assertAbsolutePath(input.path));
    } catch (error) {
      return {
        status: "error" as const,
        message: error instanceof Error ? error.message : String(error),
      };
    }
  }),
};
