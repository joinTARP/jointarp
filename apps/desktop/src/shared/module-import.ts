export interface ModuleRelease {
  readonly repository: string;
  readonly version: string;
  readonly sha256: string;
}

export const repositoryPattern = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/(?!\.+$)[A-Za-z0-9_.-]{1,100}$/u;
export const versionPattern = /^(?:0|[1-9]\d*)(?:\.(?:0|[1-9]\d*)){2}$/u;

export function releasePackageUrl({ repository, version }: ModuleRelease): string {
  const name = repository.split("/")[1]!;
  return `https://github.com/${repository}/releases/download/v${version}/${name}-v${version}.tarp`;
}

export function moduleImportArgument(args: readonly string[]): string | undefined {
  return args.length === 1 && /^tarp:/iu.test(args[0]!) ? args[0] : undefined;
}

export function parseModuleImportLink(value: string): ModuleRelease {
  if (value.length > 2048 || /[\u0000-\u0020\u007f]/u.test(value))
    throw new Error("模组导入链接无效。");
  const link = new URL(value);
  if (
    link.protocol !== "tarp:" ||
    link.host !== "import" ||
    link.username ||
    link.password ||
    link.hash ||
    !["", "/"].includes(link.pathname)
  )
    throw new Error("模组导入链接无效。");
  const { repository, version, sha256, ...extra } = Object.fromEntries(link.searchParams);
  if (
    link.searchParams.size !== 3 ||
    Object.keys(extra).length ||
    !repository ||
    !repositoryPattern.test(repository) ||
    !version ||
    version.length > 32 ||
    !versionPattern.test(version) ||
    !sha256 ||
    !/^[a-f\d]{64}$/iu.test(sha256)
  )
    throw new Error("模组导入链接须提供 GitHub 仓库、明确版本和 SHA-256。");
  return { repository, version, sha256: sha256.toLowerCase() };
}

export interface ModuleImportResult {
  readonly path: string;
  readonly name: string;
}

export interface ModuleImportState {
  readonly id: number;
  readonly status: "idle" | "selecting" | "running" | "success" | "error";
  readonly source?: string;
  readonly result?: ModuleImportResult;
  readonly message?: string;
  readonly busyNotice?: number;
  readonly canRetry?: boolean;
}
