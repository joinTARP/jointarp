import {
  type ModuleRelease,
  type ModuleImportResult,
  type ModuleImportState,
  releasePackageUrl,
} from "@shared/module-import";

import { importModulePackage } from "./import-package";

/** 任务留在宿主中，刷新页面不会丢失进度或结果。 */
export class ModuleImportService {
  private state: ModuleImportState = { id: 0, status: "idle" };
  private request?: ModuleRelease;
  constructor(
    private readonly directory: () => Promise<string>,
    private readonly importPackage = importModulePackage,
  ) {}

  get(): ModuleImportState {
    return this.state;
  }

  private available(): void {
    if (["selecting", "running"].includes(this.state.status)) {
      this.state = { ...this.state, busyNotice: (this.state.busyNotice ?? 0) + 1 };
      throw new Error("正在导入模组，请稍后重试。");
    }
  }

  start(request: ModuleRelease): void {
    this.available();
    this.request = request;
    this.state = {
      id: this.state.id + 1,
      status: "running",
      source: releasePackageUrl(request),
      canRetry: true,
    };
    void this.download();
  }

  report(error: unknown): void {
    if (["selecting", "running"].includes(this.state.status)) return;
    this.request = undefined;
    this.state = {
      id: this.state.id + 1,
      status: "error",
      message: error instanceof Error ? error.message : String(error),
    };
  }

  private async download(): Promise<void> {
    try {
      const result = await this.importPackage(await this.directory(), this.request!);
      this.state = { ...this.state, status: "success", result };
    } catch (error) {
      this.state = {
        ...this.state,
        status: "error",
        message: error instanceof Error ? error.message : String(error),
      };
    }
  }

  retry(id: number): void {
    if (id !== this.state.id || this.state.status !== "error" || !this.request)
      throw new Error("请重新选择导入来源。");
    this.start(this.request);
  }

  dismiss(id: number): void {
    if (id !== this.state.id || ["selecting", "running"].includes(this.state.status)) return;
    this.state = { id, status: "idle" };
    this.request = undefined;
  }

  async local(
    source: string,
    select: () => Promise<string | null>,
    run: (directory: string, path: string) => Promise<ModuleImportResult>,
  ): Promise<ModuleImportResult | null> {
    this.available();
    this.request = undefined;
    this.state = { id: this.state.id + 1, status: "selecting", source };
    try {
      const path = await select();
      if (!path) {
        this.state = { id: this.state.id, status: "idle" };
        return null;
      }
      this.state = { ...this.state, status: "running" };
      const result = await run(await this.directory(), path);
      this.state = { ...this.state, status: "success", result };
      return result;
    } catch (error) {
      this.state = {
        ...this.state,
        status: "error",
        message: error instanceof Error ? error.message : String(error),
      };
      throw error;
    }
  }
}
