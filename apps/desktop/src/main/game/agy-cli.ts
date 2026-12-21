import { accessSync, constants, statSync } from "node:fs";
import { delimiter, isAbsolute, join } from "node:path";

function isExecutableFile(filePath: string): boolean {
  try {
    accessSync(filePath, constants.X_OK);
    return statSync(filePath).isFile();
  } catch {
    return false;
  }
}

/** 只接受绝对路径或绝对 PATH 项，避免把同名程序交给 ACP。 */
export function resolveCli(
  names: readonly string[],
  configuredNames: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  const configured = configuredNames.map((name) => env[name]?.trim()).find(Boolean);
  if (configured) {
    if (!isAbsolute(configured) || !isExecutableFile(configured))
      throw new Error(`${configuredNames[0]} 必须是可执行的绝对路径`);
    return configured;
  }
  for (const directory of (env.PATH ?? "").split(delimiter)) {
    if (!isAbsolute(directory)) continue;
    const candidates =
      process.platform === "win32"
        ? names.flatMap((name) => [`${name}.exe`, `${name}.cmd`, `${name}.bat`])
        : names;
    for (const name of candidates) {
      const candidate = join(directory, name);
      if (isExecutableFile(candidate)) return candidate;
    }
  }
  return undefined;
}

export function resolveAgyCli(env: NodeJS.ProcessEnv = process.env): string | undefined {
  return resolveCli(["agy"], ["TARP_AGY_ACP_CLI", "AGY_ACP_CLI"], env);
}

export function resolveGrokCli(env: NodeJS.ProcessEnv = process.env): string | undefined {
  return resolveCli(["grok"], ["TARP_GROK_ACP_CLI", "GROK_ACP_CLI"], env);
}
