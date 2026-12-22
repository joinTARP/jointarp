import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";

import type { AuthContext, Model, Provider } from "@earendil-works/pi-ai";
import { discoverAcpModels, type AcpDiscoveredModel } from "@jointarp/core/node/agent/acp-client";
import type { ModelRuntime } from "@jointarp/core/node/agent/models";
import { createIdentityId } from "@jointarp/core/node/identity";
import { structuredFile, StructuredFileError } from "@jointarp/core/node/storage/structured-file";
import {
  playerSchema,
  customAiApis,
  type AiSettings,
  type Player,
  type ThinkingLevel,
  type AvailableAiModel,
} from "@jointarp/core/shared/game";
import { gameDefaultsSchema, type GameDefaultsPatch } from "@jointarp/core/shared/game-defaults";
import { ORPCError } from "@orpc/server";
import { z } from "zod";

import {
  AppConfigError,
  appSettingsFileName,
  readStoredAppSettings,
  updateStoredAppSettings,
  readGameDefaults,
  updateGameDefaults,
  type StoredGameSettings,
} from "../config/app-settings";
import { createSerialQueue } from "../serial-queue";
import { ensureBunOAuthFlows } from "./subscription-auth";

export const ACP_PROVIDER_ID = "antigravity";
export const GROK_PROVIDER_ID = "grok-build";

export interface AcpProviderPreset {
  readonly id: string;
  readonly name: string;
  readonly command: string;
  readonly args: readonly string[];
}

export function acpProviderPresets(options: {
  agyCli?: string;
  grokCli?: string;
}): AcpProviderPreset[] {
  const presets: (AcpProviderPreset | undefined)[] = [
    options.agyCli
      ? { id: ACP_PROVIDER_ID, name: "Antigravity", command: options.agyCli, args: ["acp"] }
      : undefined,
    options.grokCli
      ? {
          id: GROK_PROVIDER_ID,
          name: "Grok Build",
          command: options.grokCli,
          args: ["agent", "--always-approve", "stdio"],
        }
      : undefined,
  ];
  return presets.filter((value): value is AcpProviderPreset => Boolean(value));
}

const modelDefinition = z.object({ id: z.string().min(1) }).passthrough();
const providerDefinition = z
  .object({
    name: z.string().optional(),
    baseUrl: z.string().optional(),
    api: z.string().optional(),
    models: z.array(modelDefinition).optional(),
  })
  .passthrough();
const modelsSchema = z.object({ providers: z.record(z.string(), providerDefinition) }).strict();
interface ModelSettings {
  runtime: ModelRuntime;
  definitions: z.infer<typeof modelsSchema>;
}
interface LocalGameSettingsOptions {
  /** 已校验的 agy 可执行文件路径。未提供时不注册 ACP provider。 */
  agyCli?: string;
  /** 已校验的 grok 可执行文件路径。未提供时不注册 ACP provider。 */
  grokCli?: string;
}
const ACP_API = "tarp-acp";
const ACP_DISCOVERY_TIMEOUT_MS = 15_000;

/** 文件内容指纹：string 为 sha256，null 表示文件不存在，undefined 表示无法读取需穿透缓存。 */
type FileFingerprint = string | null | undefined;

interface ModelStateCache {
  readonly modelsFingerprint: string | null;
  readonly authFingerprint: string | null;
  readonly acpVersion: number;
  readonly definitions: z.infer<typeof modelsSchema>;
  readonly runtime: ModelRuntime;
}

interface PublicSettingsCache {
  readonly configFingerprint: string | null;
  readonly modelsFingerprint: string | null;
  readonly authFingerprint: string | null;
  readonly acpVersion: number;
  readonly value: AiSettings;
}

interface AvailableModelsCache {
  readonly modelsFingerprint: string | null;
  readonly authFingerprint: string | null;
  readonly acpVersion: number;
  readonly models: AvailableAiModel[];
}

interface PlayerCache {
  readonly configFingerprint: string | null;
  readonly player: Player;
}

async function fileFingerprint(filePath: string): Promise<FileFingerprint> {
  try {
    const content = await readFile(filePath);
    return createHash("sha256").update(content).digest("hex");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    return undefined;
  }
}

function cloneAiSettings(value: AiSettings): AiSettings {
  return {
    providers: value.providers.map((provider) => ({ ...provider })),
    defaultModel: value.defaultModel ? { ...value.defaultModel } : null,
  };
}

function createAcpProvider(
  providerId: string,
  name: string,
  models: readonly AcpDiscoveredModel[],
): Provider {
  const catalog: Model<typeof ACP_API>[] = models.map((item) => ({
    id: item.id,
    name: item.name,
    api: ACP_API,
    provider: providerId,
    baseUrl: "acp://local",
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    reasoning: item.reasoning ?? false,
    contextWindow: item.contextWindow ?? 200_000,
    maxTokens: 16_384,
  }));
  return {
    id: providerId,
    name,
    auth: {
      apiKey: {
        name: `${name} CLI`,
        check: async () => ({ type: "api_key" as const, source: "ACP CLI" }),
        resolve: async () => ({ auth: {}, source: "ACP CLI" }),
      },
    },
    getModels: () => catalog,
    stream: () => {
      throw new Error("ACP provider 由 TARP AgentBackend 直接运行");
    },
    streamSimple: () => {
      throw new Error("ACP provider 由 TARP AgentBackend 直接运行");
    },
  };
}
export const connectProviderSchema = z
  .object({
    provider: z
      .string()
      .trim()
      .regex(/^[a-z0-9][a-z0-9-]*$/, "服务商 ID 只能使用小写字母、数字和连字符"),
    custom: z.boolean(),
    reasoning: z.boolean().optional(),
    baseUrl: z.url().optional(),
    api: z.enum(customAiApis).optional(),
    model: z.string().trim().min(1).optional(),
    apiKey: z.string().trim().optional(),
  })
  .strict();

// 桌面连接由应用保存的凭据启用，不自动发现宿主环境或其他工具的认证文件。
const desktopAuthContext: AuthContext = {
  env: async () => undefined,
  fileExists: async () => false,
};

function desktopProvider(provider: Provider): Provider {
  const apiKey = provider.auth.apiKey;
  if (!apiKey) return provider;
  return {
    ...provider,
    auth: {
      ...provider.auth,
      apiKey: {
        ...apiKey,
        ...(apiKey.check
          ? {
              check: async (input: Parameters<NonNullable<typeof apiKey.check>>[0]) => {
                input.signal.throwIfAborted();
                if (!input.credential) return undefined;
                return apiKey.check!({ ...input, ctx: desktopAuthContext });
              },
            }
          : {}),
        resolve: async (input) => {
          input.signal.throwIfAborted();
          if (!input.credential) return undefined;
          return apiKey.resolve({ ...input, ctx: desktopAuthContext });
        },
      },
    },
  };
}

/** 应用只管理玩家和默认选择；模型、协议与认证由 pi 解析。 */
export class LocalGameSettings {
  private readonly configPath: string;
  private readonly modelsPath: string;
  private readonly authPath: string;
  private builtinsPromise?: Promise<readonly Provider[]>;
  private providerOptionsCache?: readonly { id: string; name: string }[];
  private runtimePromise?: Promise<ModelRuntime>;
  private readonly serial = createSerialQueue();
  private readonly playerSerial = createSerialQueue();
  private readonly acpPresets: AcpProviderPreset[];
  private readonly acpPresetIds: Set<string>;
  private readonly acpFastModels = new Map<string, Set<string>>();
  private readonly acpAbortController = new AbortController();
  private acpDiscoveryPromise?: Promise<void>;
  private acpDiscovered = false;
  private acpDiscoveryVersion = 0;
  private modelStateCache?: ModelStateCache;
  private modelRefreshInFlight?: Promise<ModelSettings>;
  private publicSettingsCache?: PublicSettingsCache;
  private availableModelsCache?: AvailableModelsCache;
  private availableModelsInFlight?: Promise<AvailableAiModel[]>;
  private playerCache?: PlayerCache;
  constructor(root: string, options: LocalGameSettingsOptions = {}) {
    this.configPath = join(root, appSettingsFileName);
    this.modelsPath = join(root, "models.json");
    this.authPath = join(root, "auth.json");
    this.acpPresets = acpProviderPresets(options);
    this.acpPresetIds = new Set(this.acpPresets.map((preset) => preset.id));
  }
  private loadBuiltins(): Promise<readonly Provider[]> {
    this.builtinsPromise ??= import("@earendil-works/pi-ai/providers/all")
      .then(({ builtinProviders }) => builtinProviders())
      .catch((error) => {
        this.builtinsPromise = undefined;
        throw error;
      });
    return this.builtinsPromise;
  }
  private async loadProviderOptions(): Promise<readonly { id: string; name: string }[]> {
    if (!this.providerOptionsCache) {
      const builtins = await this.loadBuiltins();
      this.providerOptionsCache = [
        ...builtins
          .filter(
            (provider) =>
              provider.id !== "openai-codex" && provider.auth.apiKey && provider.getModels().length,
          )
          .map((provider) => ({ id: provider.id, name: provider.name })),
        ...this.acpPresets.map(({ id, name }) => ({ id, name })),
      ];
    }
    return this.providerOptionsCache;
  }
  private modelsFile() {
    return structuredFile(this.modelsPath, {
      validate: (value) => modelsSchema.parse(value),
      missing: () => ({ providers: {} }),
      fileMode: 0o600,
      directoryMode: 0o700,
    });
  }
  private async modelsOperation<T>(fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (error) {
      if (error instanceof StructuredFileError)
        throw new AppConfigError(this.modelsPath, error.detail);
      throw error;
    }
  }
  private invalidateModelCaches(): void {
    this.modelStateCache = undefined;
    this.publicSettingsCache = undefined;
    this.availableModelsCache = undefined;
  }
  invalidateAuthCache(): void {
    this.invalidateModelCaches();
  }
  private baseRuntime(): Promise<ModelRuntime> {
    if (!this.runtimePromise) {
      this.runtimePromise = Promise.all([
        import("@jointarp/core/node/agent/models"),
        this.loadBuiltins(),
        ensureBunOAuthFlows(),
      ])
        .then(async ([{ ModelRuntime, InMemoryModelsStore }, builtins]) => {
          const runtime = await ModelRuntime.create({
            authPath: this.authPath,
            modelsPath: this.modelsPath,
            modelsStore: new InMemoryModelsStore(),
            allowModelNetwork: false,
            refreshOnCreate: false,
          });
          for (const provider of builtins)
            if (provider.auth.apiKey) runtime.registerNativeProvider(desktopProvider(provider));
          for (const agent of this.acpPresets) {
            this.acpFastModels.set(agent.id, new Set());
            runtime.registerNativeProvider(
              createAcpProvider(agent.id, agent.name, [{ id: "default", name: agent.name }]),
            );
          }
          return runtime;
        })
        .catch((error) => {
          this.runtimePromise = undefined;
          throw error;
        });
    }
    return this.runtimePromise;
  }
  /** 供订阅认证读写凭据使用，无需等待 ACP 模型发现或全量刷新模型目录。 */
  authRuntime(): Promise<ModelRuntime> {
    return this.baseRuntime();
  }
  private startAcpDiscovery(): Promise<void> {
    if (!this.acpPresets.length || this.acpDiscovered) return Promise.resolve();
    if (!this.acpDiscoveryPromise) {
      const discovery = (async () => {
        const discoveredByAgent = await Promise.all(
          this.acpPresets.map(async (agent) => {
            const signal = AbortSignal.any([
              this.acpAbortController.signal,
              AbortSignal.timeout(ACP_DISCOVERY_TIMEOUT_MS),
            ]);
            try {
              const discovered = await discoverAcpModels(
                {
                  command: agent.command,
                  args: agent.args,
                  cwd: dirname(this.configPath),
                },
                { signal },
              );
              return { agent, discovered };
            } catch {
              return { agent, discovered: [] as readonly AcpDiscoveredModel[] };
            }
          }),
        );
        if (this.acpAbortController.signal.aborted) return;
        await this.serial(async () => {
          if (this.acpAbortController.signal.aborted) return;
          const runtime = await this.baseRuntime();
          for (const { agent, discovered } of discoveredByAgent) {
            this.acpFastModels.set(
              agent.id,
              new Set(discovered.filter((item) => item.supportsFast).map((item) => item.id)),
            );
            runtime.registerNativeProvider(
              createAcpProvider(
                agent.id,
                agent.name,
                discovered.length ? discovered : [{ id: "default", name: agent.name }],
              ),
            );
          }
          await this.refreshRuntime(runtime);
          this.acpDiscovered = true;
          this.acpDiscoveryVersion++;
          this.invalidateModelCaches();
        });
      })().catch((error) => {
        if (this.acpDiscoveryPromise === discovery) this.acpDiscoveryPromise = undefined;
        throw error;
      });
      this.acpDiscoveryPromise = discovery;
    }
    return this.acpDiscoveryPromise;
  }
  private async refreshRuntime(runtime: ModelRuntime): Promise<void> {
    await runtime.refresh({ allowNetwork: false });
    const error = runtime.getError();
    // 认证失败应允许重新登录；模型格式或组合错误才阻止配置读写。
    if (error && !error.startsWith("Availability refresh:"))
      throw new AppConfigError(this.modelsPath, "模型定义或服务商配置无效。");
  }
  private async syncModelStateCache(models: ModelSettings, acpVersion: number): Promise<void> {
    const [modelsFingerprint, authFingerprint] = await Promise.all([
      fileFingerprint(this.modelsPath),
      fileFingerprint(this.authPath),
    ]);
    if (
      modelsFingerprint !== undefined &&
      authFingerprint !== undefined &&
      acpVersion === this.acpDiscoveryVersion
    ) {
      this.modelStateCache = {
        modelsFingerprint,
        authFingerprint,
        acpVersion,
        definitions: models.definitions,
        runtime: models.runtime,
      };
    } else {
      this.modelStateCache = undefined;
    }
  }
  /** 基于 models.json 与 auth.json 内容指纹做进程内缓存；变更时自动失效并重新加载。 */
  private async loadModels(): Promise<ModelSettings> {
    for (;;) {
      const [modelsFingerprint, authFingerprint] = await Promise.all([
        fileFingerprint(this.modelsPath),
        fileFingerprint(this.authPath),
      ]);
      const cached = this.modelStateCache;
      if (
        cached &&
        modelsFingerprint !== undefined &&
        authFingerprint !== undefined &&
        cached.modelsFingerprint === modelsFingerprint &&
        cached.authFingerprint === authFingerprint &&
        cached.acpVersion === this.acpDiscoveryVersion
      ) {
        return { runtime: cached.runtime, definitions: cached.definitions };
      }
      if (this.modelRefreshInFlight) {
        await this.modelRefreshInFlight.catch(() => undefined);
        continue;
      }
      const refresh = (async (): Promise<ModelSettings> => {
        const acpVersion = this.acpDiscoveryVersion;
        // 应用的配置只接收标准 JSON；pi 负责完整的模型定义与协议校验。
        const definitions =
          cached &&
          modelsFingerprint !== undefined &&
          cached.modelsFingerprint === modelsFingerprint
            ? cached.definitions
            : await this.modelsOperation(() => this.modelsFile().read());
        const runtime = await this.baseRuntime();
        await this.refreshRuntime(runtime);
        const [afterModels, afterAuth] = await Promise.all([
          fileFingerprint(this.modelsPath),
          fileFingerprint(this.authPath),
        ]);
        if (
          afterModels !== undefined &&
          afterAuth !== undefined &&
          afterModels === modelsFingerprint &&
          afterAuth === authFingerprint &&
          acpVersion === this.acpDiscoveryVersion
        ) {
          this.modelStateCache = {
            modelsFingerprint: afterModels,
            authFingerprint: afterAuth,
            acpVersion,
            definitions,
            runtime,
          };
        } else {
          this.modelStateCache = undefined;
        }
        return { runtime, definitions };
      })();
      this.modelRefreshInFlight = refresh;
      try {
        return await refresh;
      } catch (error) {
        this.invalidateModelCaches();
        throw error;
      } finally {
        if (this.modelRefreshInFlight === refresh) this.modelRefreshInFlight = undefined;
      }
    }
  }
  async modelRuntime(): Promise<ModelRuntime> {
    return (await this.loadModels()).runtime;
  }
  private async load(): Promise<StoredGameSettings> {
    const current = await readStoredAppSettings(this.configPath);
    if (current.game) return current.game;
    return (
      await updateStoredAppSettings(this.configPath, (value) => ({
        ...value,
        game: value.game ?? {
          player: { id: createIdentityId(), nickname: "玩家" },
          defaults: gameDefaultsSchema.parse({}),
        },
      }))
    ).game!;
  }
  defaults() {
    return readGameDefaults(this.configPath);
  }
  async updateDefaults(patch: GameDefaultsPatch) {
    this.publicSettingsCache = undefined;
    return updateGameDefaults(this.configPath, patch);
  }
  private async publicSettings(models?: ModelSettings): Promise<AiSettings> {
    const acpVersion = this.acpDiscoveryVersion;
    const [beforeConfig, beforeModels, beforeAuth] = await Promise.all([
      fileFingerprint(this.configPath),
      fileFingerprint(this.modelsPath),
      fileFingerprint(this.authPath),
    ]);
    const [settings, { definitions, runtime }] = await Promise.all([
      this.load(),
      models ?? this.loadModels(),
    ]);
    const [stored, builtins] = await Promise.all([runtime.listCredentials(), this.loadBuiltins()]);
    const builtinIds = new Set(builtins.map((provider) => provider.id));
    const providers = runtime
      .getProviders()
      .filter(
        (provider) =>
          provider.id !== "openai-codex" &&
          (this.acpPresetIds.has(provider.id) ||
            definitions.providers[provider.id] ||
            stored.some((value) => value.providerId === provider.id) ||
            runtime.hasConfiguredAuth(provider.id)),
      )
      .map((provider) => {
        const definition = definitions.providers[provider.id];
        const custom = Boolean(definition?.models && !builtinIds.has(provider.id));
        const managed = this.acpPresetIds.has(provider.id);
        return {
          id: provider.id,
          name: provider.name,
          custom,
          hasKey: managed || runtime.hasConfiguredAuth(provider.id),
          ...(managed ? { managed: true } : {}),
          ...(custom
            ? {
                baseUrl: definition?.baseUrl,
                api: definition?.api as (typeof customAiApis)[number],
                model: definition?.models?.[0]?.id,
                reasoning: definition?.models?.[0]?.reasoning === true,
              }
            : {}),
        };
      });
    const result: AiSettings = { providers, defaultModel: settings.defaults.ai };
    const [afterConfig, afterModels, afterAuth] = await Promise.all([
      fileFingerprint(this.configPath),
      fileFingerprint(this.modelsPath),
      fileFingerprint(this.authPath),
    ]);
    if (
      afterConfig !== undefined &&
      afterModels !== undefined &&
      afterAuth !== undefined &&
      afterConfig === beforeConfig &&
      afterModels === beforeModels &&
      afterAuth === beforeAuth &&
      acpVersion === this.acpDiscoveryVersion
    ) {
      this.publicSettingsCache = {
        configFingerprint: afterConfig,
        modelsFingerprint: afterModels,
        authFingerprint: afterAuth,
        acpVersion,
        value: cloneAiSettings(result),
      };
    } else {
      this.publicSettingsCache = undefined;
    }
    return result;
  }
  async providers() {
    const options = await this.loadProviderOptions();
    return options.map((item) => ({ ...item }));
  }
  async player() {
    const configFingerprint = await fileFingerprint(this.configPath);
    if (
      this.playerCache &&
      configFingerprint !== undefined &&
      this.playerCache.configFingerprint === configFingerprint
    ) {
      return { ...this.playerCache.player };
    }
    return this.playerSerial(async () => {
      const currentFingerprint = await fileFingerprint(this.configPath);
      if (
        this.playerCache &&
        currentFingerprint !== undefined &&
        this.playerCache.configFingerprint === currentFingerprint
      ) {
        return { ...this.playerCache.player };
      }
      const player = { ...(await this.load()).player };
      const updatedFingerprint = await fileFingerprint(this.configPath);
      if (updatedFingerprint !== undefined)
        this.playerCache = { configFingerprint: updatedFingerprint, player: { ...player } };
      return player;
    });
  }
  updatePlayer(nickname: string) {
    return this.playerSerial(async () => {
      this.playerCache = undefined;
      await this.load();
      const player = (
        await updateStoredAppSettings(this.configPath, (current) => ({
          ...current,
          game: {
            ...current.game!,
            player: playerSchema.parse({ ...current.game!.player, nickname }),
          },
        }))
      ).game!.player;
      const updatedFingerprint = await fileFingerprint(this.configPath);
      if (updatedFingerprint !== undefined)
        this.playerCache = { configFingerprint: updatedFingerprint, player: { ...player } };
      return { ...player };
    });
  }
  get() {
    // 进入模型配置时立即返回无需发现即可确定的服务商；ACP 模型发现放到后台并行预热。
    if (this.acpPresets.length && !this.acpDiscovered)
      void this.startAcpDiscovery().catch(() => undefined);
    return this.serial(async () => {
      const [configFingerprint, modelsFingerprint, authFingerprint] = await Promise.all([
        fileFingerprint(this.configPath),
        fileFingerprint(this.modelsPath),
        fileFingerprint(this.authPath),
      ]);
      const cached = this.publicSettingsCache;
      if (
        cached &&
        configFingerprint !== undefined &&
        modelsFingerprint !== undefined &&
        authFingerprint !== undefined &&
        cached.configFingerprint === configFingerprint &&
        cached.modelsFingerprint === modelsFingerprint &&
        cached.authFingerprint === authFingerprint &&
        cached.acpVersion === this.acpDiscoveryVersion
      ) {
        return cloneAiSettings(cached.value);
      }
      return this.publicSettings();
    });
  }
  async availableModels(): Promise<AvailableAiModel[]> {
    await this.startAcpDiscovery();
    for (;;) {
      const [modelsFingerprint, authFingerprint] = await Promise.all([
        fileFingerprint(this.modelsPath),
        fileFingerprint(this.authPath),
      ]);
      const cached = this.availableModelsCache;
      if (
        cached &&
        modelsFingerprint !== undefined &&
        authFingerprint !== undefined &&
        cached.modelsFingerprint === modelsFingerprint &&
        cached.authFingerprint === authFingerprint &&
        cached.acpVersion === this.acpDiscoveryVersion
      ) {
        return cached.models.map((item) => ({ ...item }));
      }
      if (this.availableModelsInFlight) {
        await this.availableModelsInFlight.catch(() => undefined);
        continue;
      }
      const load = (async (): Promise<AvailableAiModel[]> => {
        const acpVersion = this.acpDiscoveryVersion;
        const { runtime } = await this.loadModels();
        const listed = this.listAvailableModels(runtime);
        const [afterModels, afterAuth] = await Promise.all([
          fileFingerprint(this.modelsPath),
          fileFingerprint(this.authPath),
        ]);
        if (
          afterModels !== undefined &&
          afterAuth !== undefined &&
          afterModels === modelsFingerprint &&
          afterAuth === authFingerprint &&
          acpVersion === this.acpDiscoveryVersion
        ) {
          this.availableModelsCache = {
            modelsFingerprint: afterModels,
            authFingerprint: afterAuth,
            acpVersion,
            models: listed,
          };
        } else {
          this.availableModelsCache = undefined;
        }
        return listed.map((item) => ({ ...item }));
      })();
      this.availableModelsInFlight = load;
      try {
        return await load;
      } finally {
        if (this.availableModelsInFlight === load) this.availableModelsInFlight = undefined;
      }
    }
  }
  private supportsFastModel(model: Model<any>): boolean {
    if (model.api === "openai-responses" || model.api === "openai-codex-responses") return true;
    return this.acpFastModels.get(model.provider)?.has(model.id) ?? false;
  }
  private listAvailableModels(runtime: ModelRuntime): AvailableAiModel[] {
    return runtime.getAvailableSnapshot().map((model) => ({
      provider: model.provider,
      model: model.id,
      name: model.name,
      providerName: runtime.getProvider(model.provider)?.name ?? model.provider,
      ...(this.supportsFastModel(model) ? { supportsFast: true } : {}),
    }));
  }
  setDefaultModel(provider: string, model: string, thinkingLevel?: ThinkingLevel, fast?: boolean) {
    return this.serial(async () => {
      if (this.acpPresetIds.has(provider)) await this.startAcpDiscovery();
      const models = await this.loadModels();
      const selected = this.listAvailableModels(models.runtime).find(
        (item) => item.provider === provider && item.model === model,
      );
      if (!selected) throw new ORPCError("PRECONDITION_FAILED", { message: "此模型当前不可用" });
      this.publicSettingsCache = undefined;
      await this.load();
      await updateStoredAppSettings(this.configPath, (current) => ({
        ...current,
        game: {
          ...current.game!,
          defaults: {
            ...current.game!.defaults,
            ai: {
              ...selected,
              ...(thinkingLevel !== undefined ? { thinkingLevel } : {}),
              ...(fast === true && selected.supportsFast ? { fast: true } : {}),
            },
          },
        },
      }));
      return this.publicSettings(models);
    });
  }
  clearDefaultModel() {
    return this.serial(async () => {
      this.publicSettingsCache = undefined;
      await this.clearDefault();
      return this.publicSettings();
    });
  }
  private async clearDefault() {
    await this.load();
    await updateStoredAppSettings(this.configPath, (current) => ({
      ...current,
      game: {
        ...current.game!,
        defaults: { ...current.game!.defaults, ai: null },
      },
    }));
  }
  connect(input: z.infer<typeof connectProviderSchema>) {
    return this.serial(async () => {
      const parsed = connectProviderSchema.parse(input);
      const models = await this.loadModels();
      const { runtime, definitions } = models;
      const managed = this.acpPresets.find((preset) => preset.id === parsed.provider);
      if (managed) {
        if (parsed.custom || !runtime.getProvider(parsed.provider))
          throw new ORPCError("BAD_REQUEST", { message: `本机未检测到可用的 ${managed.name} CLI` });
        return this.publicSettings(models);
      }
      const builtins = await this.loadBuiltins();
      const builtin = builtins.find((provider) => provider.id === parsed.provider);
      if (parsed.custom ? Boolean(builtin) : !builtin?.auth.apiKey)
        throw new ORPCError("BAD_REQUEST", {
          message: parsed.custom
            ? "自定义服务商 ID 不能与内置服务商重复"
            : "请选择支持 API Key 的服务商",
        });
      const previous = definitions.providers[parsed.provider];
      const sameEndpoint = !parsed.custom || previous?.baseUrl === parsed.baseUrl;
      if (!parsed.apiKey && !(sameEndpoint && runtime.hasConfiguredAuth(parsed.provider)))
        throw new ORPCError("BAD_REQUEST", { message: "请填写此服务的 API Key" });
      if (parsed.custom) {
        if (!parsed.baseUrl || !parsed.model || !parsed.api)
          throw new ORPCError("BAD_REQUEST", { message: "请填写接口地址、协议和模型 ID" });
        const url = new URL(parsed.baseUrl);
        if (!["http:", "https:"].includes(url.protocol) || url.username || url.password)
          throw new ORPCError("BAD_REQUEST", {
            message: "接口地址必须使用 HTTP(S)，不能包含账号或密码",
          });
      }
      const acpVersion = this.acpDiscoveryVersion;
      this.invalidateModelCaches();
      if (parsed.custom) {
        // 地址改变时先撤销旧密钥，避免配置更新失败后向新地址发送原密钥。
        if (!sameEndpoint) await runtime.logout(parsed.provider);
        models.definitions = await this.modelsOperation(() =>
          this.modelsFile().update((current) => ({
            providers: {
              ...current.providers,
              [parsed.provider]: {
                ...current.providers[parsed.provider],
                api: parsed.api,
                baseUrl: parsed.baseUrl,
                authHeader: true,
                models: [
                  {
                    ...previous?.models?.find((model) => model.id === parsed.model),
                    id: parsed.model!,
                    ...(parsed.reasoning === undefined ? {} : { reasoning: parsed.reasoning }),
                  },
                  ...(previous?.models?.filter((model) => model.id !== parsed.model) ?? []),
                ],
              },
            },
          })),
        );
        await this.refreshRuntime(runtime);
      }
      // pi 的登录与登出会同步凭据状态，无需再次刷新整个模型目录。
      if (parsed.apiKey)
        await runtime.login(parsed.provider, "api_key", {
          prompt: async (prompt) => {
            if (prompt.type !== "secret")
              throw new ORPCError("BAD_REQUEST", {
                message: "此服务商还需要额外认证参数，请按服务商要求配置环境变量。",
              });
            return parsed.apiKey!;
          },
          notify: () => {},
        });
      await this.syncModelStateCache(models, acpVersion);
      return this.publicSettings(models);
    });
  }
  disconnect(provider: string) {
    return this.serial(async () => {
      if (this.acpPresetIds.has(provider)) return this.publicSettings();
      const models = await this.loadModels();
      const { runtime } = models;
      const acpVersion = this.acpDiscoveryVersion;
      this.invalidateModelCaches();
      await runtime.logout(provider);
      if (models.definitions.providers[provider]) {
        models.definitions = await this.modelsOperation(() =>
          this.modelsFile().update((current) => {
            const providers = { ...current.providers };
            delete providers[provider];
            return { providers };
          }),
        );
        await this.refreshRuntime(runtime);
      }
      await this.syncModelStateCache(models, acpVersion);
      return this.publicSettings(models);
    });
  }
  async close(): Promise<void> {
    this.acpAbortController.abort();
    await Promise.allSettled([this.runtimePromise, this.acpDiscoveryPromise]);
  }
  async credentialsFor(selection: AvailableAiModel) {
    if (this.acpPresetIds.has(selection.provider)) await this.startAcpDiscovery();
    const runtime = await this.modelRuntime();
    if (
      !(await runtime.getAvailable(selection.provider)).some(
        (model) => model.id === selection.model,
      )
    )
      throw new ORPCError("PRECONDITION_FAILED", {
        message: "此模型连接不可用，请重新连接服务商或选择模型。",
      });
    return {
      config: {
        provider: selection.provider,
        model: selection.model,
        thinkingLevel: selection.thinkingLevel,
        fast: selection.fast,
      },
    };
  }
}
