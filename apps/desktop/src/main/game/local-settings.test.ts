import { it, onTestFinished } from "bun:test";
import { strict as assert } from "node:assert";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { openaiCodexProvider } from "@earendil-works/pi-ai/providers/openai-codex";
import { waitFor } from "@jointarp/module/testing/async";

import { LocalGameSettings } from "./local-settings";
import { SubscriptionAuth } from "./subscription-auth";

it("检测到 agy 时注册托管 Antigravity，且不创建凭据文件", async () => {
  const root = await mkdtemp(join(tmpdir(), "tarp-agy-settings-"));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const agyCli = join(root, "agy");
  await writeFile(agyCli, "#!/bin/sh\n");
  await chmod(agyCli, 0o755);
  const previousPiAgentDir = process.env.PI_CODING_AGENT_DIR;
  const settings = new LocalGameSettings(root, { agyCli });
  const provider = (await settings.get()).providers.find((item) => item.id === "antigravity");
  assert.equal(provider?.managed, true);
  assert.equal(provider?.hasKey, true);
  const model = (await settings.availableModels()).find((item) => item.provider === "antigravity");
  assert.ok(model);
  const connected = await settings.connect({
    provider: "antigravity",
    custom: false,
  });
  assert.equal(connected.providers.find((item) => item.id === "antigravity")?.managed, true);
  await settings.setDefaultModel(model.provider, model.model);
  assert.equal((await settings.credentialsFor(model)).config.provider, "antigravity");
  await settings.close();
  assert.equal(process.env.PI_CODING_AGENT_DIR, previousPiAgentDir);
});

it("检测到 grok 时注册托管 Grok Build ACP", async () => {
  const root = await mkdtemp(join(tmpdir(), "tarp-grok-settings-"));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const grokCli = join(root, "grok");
  await writeFile(grokCli, "#!/bin/sh\n");
  await chmod(grokCli, 0o755);
  const settings = new LocalGameSettings(root, { grokCli });
  const provider = (await settings.get()).providers.find((item) => item.id === "grok-build");
  assert.deepEqual(provider, {
    id: "grok-build",
    name: "Grok Build",
    custom: false,
    hasKey: true,
    managed: true,
  });
  assert.ok((await settings.availableModels()).some((item) => item.provider === "grok-build"));
  await settings.close();
});

it("快速模式能力标识仅对支持模型输出，并持久化与透传 fast", async () => {
  const root = await mkdtemp(join(tmpdir(), "tarp-fast-settings-"));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const grokCli = join(root, "grok");
  await writeFile(
    grokCli,
    `#!${process.execPath}
const readline = require("node:readline");
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        protocolVersion: 1,
        _meta: {
          modelState: {
            availableModels: [
              { modelId: "grok-fast", name: "Grok Fast", _meta: { modelOptions: [{ id: "fast", name: "Speed", kind: "boolean", values: [{ value: "false", name: "Standard" }, { value: "true", name: "Fast" }] }] } },
              { modelId: "grok-normal", name: "Grok Normal", _meta: {} }
            ]
          }
        }
      }
    }) + "\\n");
  }
});
`,
  );
  await chmod(grokCli, 0o755);
  const settings = new LocalGameSettings(root, { grokCli });
  await settings.connect({ provider: "openai", custom: false, apiKey: "openai-key" });
  await settings.connect({
    provider: "custom-chat",
    custom: true,
    api: "openai-completions",
    baseUrl: "https://chat.example/v1",
    model: "chat-model",
    apiKey: "chat-key",
  });
  const available = await settings.availableModels();
  const grokFast = available.find((m) => m.provider === "grok-build" && m.model === "grok-fast")!;
  const grokNormal = available.find(
    (m) => m.provider === "grok-build" && m.model === "grok-normal",
  )!;
  const openaiModel = available.find((m) => m.provider === "openai")!;
  const customChat = available.find((m) => m.provider === "custom-chat")!;
  assert.equal(grokFast.supportsFast, true);
  assert.equal(grokNormal.supportsFast, undefined);
  assert.equal(openaiModel.supportsFast, true);
  assert.equal(customChat.supportsFast, undefined);

  await settings.setDefaultModel(grokFast.provider, grokFast.model, "high", true);
  const savedFast = (await settings.get()).defaultModel!;
  assert.equal(savedFast.fast, true);
  assert.equal((await settings.credentialsFor(savedFast)).config.fast, true);

  await settings.setDefaultModel(grokNormal.provider, grokNormal.model, undefined, true);
  const savedNormal = (await settings.get()).defaultModel!;
  assert.equal(savedNormal.fast, undefined);
  assert.equal((await settings.credentialsFor(savedNormal)).config.fast, undefined);

  await settings.setDefaultModel(customChat.provider, customChat.model, undefined, true);
  assert.equal((await settings.get()).defaultModel?.fast, undefined);
  await settings.close();
});

it("身份稳定，同服务商更新覆盖原凭据，模型与密钥由 pi 提供且不回显", async () => {
  const root = await mkdtemp(join(tmpdir(), "tarp-settings-"));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const settings = new LocalGameSettings(root);
  const [a, b] = await Promise.all([settings.player(), new LocalGameSettings(root).player()]);
  assert.equal(a.id, b.id);
  const connected = await settings.connect({
    provider: "openai",
    custom: false,
    apiKey: "first-key",
  });
  assert.equal(connected.providers.find((provider) => provider.id === "openai")?.hasKey, true);
  const available = await settings.availableModels();
  const models = available.filter((model) => model.provider === "openai");
  assert.ok(models.length > 1);
  assert.equal((await settings.get()).defaultModel, null);
  await settings.setDefaultModel("openai", models[0].model);
  await settings.setDefaultModel("openai", models[1].model);
  await settings.connect({ provider: "openai", custom: false, apiKey: "second-key" });
  await settings.connect({ provider: "openai", custom: false });
  const saved = await settings.get();
  assert.equal(saved.providers.filter((provider) => provider.id === "openai").length, 1);
  assert.equal(saved.defaultModel?.model, models[1].model);
  assert.equal(JSON.stringify(saved).includes("second-key"), false);
  const auth = JSON.parse(await readFile(join(root, "auth.json"), "utf8"));
  assert.equal(auth.openai.key, "second-key");
  assert.equal(
    (await (await settings.modelRuntime()).getAuth("openai"))?.auth.apiKey,
    "second-key",
  );
  const disk = await readFile(join(root, "settings.json"), "utf8");
  assert.ok(!disk.includes("key"));
  assert.ok(!disk.includes("profiles"));
  const reopened = new LocalGameSettings(root);
  assert.equal((await reopened.player()).id, a.id);
  assert.equal((await reopened.get()).defaultModel?.model, models[1].model);
  assert.equal((await reopened.credentialsFor(models[1])).config.model, models[1].model);
  await assert.rejects(settings.connect({ provider: "anthropic", custom: false }));
  await assert.rejects(settings.setDefaultModel("openai", "nonexistent-model"));
  await settings.disconnect("openai");
  assert.equal((await settings.get()).defaultModel?.model, models[1].model);
  assert.ok(!(await settings.availableModels()).some((model) => model.provider === "openai"));
  await assert.rejects(settings.credentialsFor(models[1]));
});

it("自定义服务使用 pi 模型定义，保留其他服务配置，地址变更必须重新提供密钥", async () => {
  const root = await mkdtemp(join(tmpdir(), "tarp-models-"));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const settings = new LocalGameSettings(root);
  const input = {
    provider: "test-service",
    custom: true,
    api: "openai-completions" as const,
    baseUrl: "https://first.example/v1",
    model: "test-model",
  };
  const connected = await settings.connect({ ...input, apiKey: "custom-key" });
  assert.equal(
    connected.providers.find((provider) => provider.id === input.provider)?.hasKey,
    true,
  );
  const available = await settings.availableModels();
  const selected = available.find((model) => model.provider === input.provider)!;
  assert.equal(selected.model, input.model);
  const runtime = await settings.modelRuntime();
  assert.equal(runtime.getModel(input.provider, input.model)?.baseUrl, input.baseUrl);
  assert.equal((await runtime.getAuth(input.provider))?.auth.apiKey, "custom-key");
  const path = join(root, "models.json");
  const definitions = JSON.parse(await readFile(path, "utf8"));
  definitions.providers[input.provider].models[0].contextWindow = 64000;
  definitions.providers[input.provider].models[0].reasoning = true;
  definitions.providers.other = {
    api: "openai-responses",
    baseUrl: "https://other.example/v1",
    models: [{ id: "other-model" }],
  };
  await writeFile(path, JSON.stringify(definitions));
  // 单独读取也必须加载人工修改，不能依赖后续连接操作刷新目录。
  assert.equal(
    (await settings.modelRuntime()).getModel(input.provider, input.model)?.contextWindow,
    64000,
  );
  await settings.connect(input);
  assert.equal(
    (await settings.modelRuntime()).getModel(input.provider, input.model)?.contextWindow,
    64000,
  );
  assert.equal(
    (await settings.modelRuntime()).getModel(input.provider, input.model)?.reasoning,
    true,
  );
  await assert.rejects(settings.connect({ ...input, baseUrl: "https://second.example/v1" }));
  const updated = await settings.connect({
    ...input,
    baseUrl: "https://second.example/v1",
    apiKey: "new-key",
  });
  const provider = updated.providers.find((provider) => provider.id === input.provider);
  assert.equal(provider?.baseUrl, "https://second.example/v1");
  assert.equal(provider?.hasKey, true);
  const stored = JSON.parse(await readFile(path, "utf8"));
  assert.equal(stored.providers[input.provider].baseUrl, "https://second.example/v1");
  assert.deepEqual(stored.providers.other, definitions.providers.other);
  assert.ok(!(await readFile(path, "utf8")).includes("new-key"));
  const disconnected = await settings.disconnect(input.provider);
  assert.ok(!disconnected.providers.some((provider) => provider.id === input.provider));
  assert.deepEqual(JSON.parse(await readFile(path, "utf8")).providers, {
    other: definitions.providers.other,
  });
  await assert.rejects(settings.credentialsFor(selected));
});

it("桌面连接忽略外部认证环境，保存密钥后可用，断开与重启后不会自动恢复", async () => {
  const root = await mkdtemp(join(tmpdir(), "tarp-ambient-auth-"));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const variables = {
    MINIMAX_API_KEY: "external-minimax-key",
    ANTHROPIC_AUTH_TOKEN: "external-anthropic-token",
    AWS_ACCESS_KEY_ID: "external-aws-id",
    AWS_SECRET_ACCESS_KEY: "external-aws-secret",
    CLOUDFLARE_ACCOUNT_ID: "external-cloudflare-account",
  };
  const previous = Object.fromEntries(Object.keys(variables).map((key) => [key, process.env[key]]));
  Object.assign(process.env, variables);
  onTestFinished(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  const settings = new LocalGameSettings(root);
  assert.deepEqual((await settings.get()).providers, []);
  assert.deepEqual(await settings.availableModels(), []);
  const runtime = await settings.modelRuntime();
  for (const provider of ["minimax", "anthropic", "amazon-bedrock"])
    assert.equal(await runtime.getAuth(provider), undefined);
  await runtime.setRuntimeApiKey("cloudflare-workers-ai", "saved-cloudflare-key");
  assert.equal(await runtime.getAuth("cloudflare-workers-ai"), undefined);
  await runtime.removeRuntimeApiKey("cloudflare-workers-ai");
  await assert.rejects(settings.connect({ provider: "minimax", custom: false }));
  await writeFile(
    join(root, "models.json"),
    JSON.stringify({ providers: { minimax: { baseUrl: "https://example.com/anthropic" } } }),
  );
  await settings.connect({ provider: "minimax", custom: false, apiKey: "saved-minimax-key" });
  const selected = (await settings.availableModels()).find(
    (model) => model.provider === "minimax",
  )!;
  assert.ok(selected);
  assert.equal((await runtime.getAuth("minimax"))?.auth.apiKey, "saved-minimax-key");
  assert.equal(
    runtime.getModel("minimax", selected.model)?.baseUrl,
    "https://example.com/anthropic",
  );
  await settings.setDefaultModel(selected.provider, selected.model);
  const disconnected = await settings.disconnect("minimax");
  assert.deepEqual(disconnected.providers, []);
  assert.equal(disconnected.defaultModel?.model, selected.model);
  assert.deepEqual(await settings.availableModels(), []);
  assert.equal(await runtime.getAuth("minimax"), undefined);
  await assert.rejects(settings.credentialsFor(selected));
  const reopened = new LocalGameSettings(root);
  assert.deepEqual((await reopened.get()).providers, []);
  assert.deepEqual(await reopened.availableModels(), []);
  await reopened.connect({ provider: "minimax", custom: false, apiKey: "reconnected-key" });
  assert.equal(
    (await (await reopened.modelRuntime()).getAuth("minimax"))?.auth.apiKey,
    "reconnected-key",
  );
  assert.equal(process.env.MINIMAX_API_KEY, "external-minimax-key");
});

it("慢 ACP 模型发现不阻塞设置首屏，同进程重复读取走缓存且仅发现一次", async () => {
  const root = await mkdtemp(join(tmpdir(), "tarp-acp-cache-"));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const agyLog = join(root, "agy-runs.log");
  const grokLog = join(root, "grok-runs.log");
  const writeSlowMockCli = async (
    cliPath: string,
    logPath: string,
    modelId: string,
    modelName: string,
    delayMs: number,
  ) => {
    await writeFile(
      cliPath,
      `#!${process.execPath}
const fs = require("node:fs");
const readline = require("node:readline");
fs.appendFileSync(${JSON.stringify(logPath)}, "run\\n");
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    setTimeout(() => {
      process.stdout.write(JSON.stringify({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          protocolVersion: 1,
          _meta: {
            modelState: {
              availableModels: [{ modelId: ${JSON.stringify(modelId)}, name: ${JSON.stringify(modelName)} }]
            }
          }
        }
      }) + "\\n");
    }, ${delayMs});
  }
});
`,
    );
    await chmod(cliPath, 0o755);
  };
  const agyCli = join(root, "agy");
  const grokCli = join(root, "grok");
  await Promise.all([
    writeSlowMockCli(agyCli, agyLog, "agy-pro", "Agy Pro", 450),
    writeSlowMockCli(grokCli, grokLog, "grok-pro", "Grok Pro", 450),
  ]);
  const settings = new LocalGameSettings(root, { agyCli, grokCli });
  onTestFinished(() => settings.close());

  const startedAt = performance.now();
  const [aiSettings, providerList, player, credentials] = await Promise.all([
    settings.get(),
    settings.providers(),
    settings.player(),
    settings.authRuntime().then((runtime) => runtime.listCredentials()),
  ]);
  const firstScreenMs = performance.now() - startedAt;
  assert.ok(firstScreenMs < 350, `设置首屏不应等待 ACP 发现，实际耗时 ${firstScreenMs}ms`);
  assert.equal(aiSettings.providers.find((item) => item.id === "antigravity")?.managed, true);
  assert.equal(aiSettings.providers.find((item) => item.id === "grok-build")?.managed, true);
  assert.ok(providerList.some((item) => item.id === "antigravity"));
  assert.ok(providerList.some((item) => item.id === "grok-build"));
  assert.equal(player.nickname, "玩家");
  assert.deepEqual(credentials, []);

  // 同进程重复读取与枚举：并行等待首次发现完成，随后多次调用全部命中缓存，不重复启动 CLI。
  const firstModels = await settings.availableModels();
  assert.ok(
    firstModels.some((item) => item.provider === "antigravity" && item.model === "agy-pro"),
  );
  assert.ok(
    firstModels.some((item) => item.provider === "grok-build" && item.model === "grok-pro"),
  );
  const secondModels = await settings.availableModels();
  const repeatedSettings = await settings.get();
  assert.deepEqual(secondModels, firstModels);
  assert.equal(repeatedSettings.providers.length, aiSettings.providers.length);
  const agyRuns = (await readFile(agyLog, "utf8")).trim().split("\n");
  const grokRuns = (await readFile(grokLog, "utf8")).trim().split("\n");
  assert.equal(agyRuns.length, 1);
  assert.equal(grokRuns.length, 1);
});

it("缓存命中后，连接、改密钥、断开、改 models.json 与订阅登出均立即失效并读到最新状态", async () => {
  const root = await mkdtemp(join(tmpdir(), "tarp-cache-invalidate-"));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const settings = new LocalGameSettings(root);
  onTestFinished(() => settings.close());

  // 预热进程内缓存
  assert.deepEqual((await settings.get()).providers, []);
  assert.deepEqual(await settings.availableModels(), []);
  assert.deepEqual((await settings.get()).providers, []);
  assert.deepEqual(await settings.availableModels(), []);

  // 连接内置服务商后缓存立即失效
  await settings.connect({ provider: "openai", custom: false, apiKey: "key-v1" });
  assert.equal((await settings.get()).providers.find((item) => item.id === "openai")?.hasKey, true);
  const openaiModel = (await settings.availableModels()).find((item) => item.provider === "openai");
  assert.ok(openaiModel);

  // 更新密钥后立即读到新密钥
  await settings.connect({ provider: "openai", custom: false, apiKey: "key-v2" });
  assert.equal((await (await settings.modelRuntime()).getAuth("openai"))?.auth.apiKey, "key-v2");

  // 断开后绝不残留“已连接”缓存
  await settings.disconnect("openai");
  assert.equal(
    (await settings.get()).providers.some((item) => item.id === "openai"),
    false,
  );
  assert.equal(
    (await settings.availableModels()).some((item) => item.provider === "openai"),
    false,
  );
  await assert.rejects(settings.credentialsFor(openaiModel));

  // 手工修改 models.json 后缓存立即失效
  const modelsPath = join(root, "models.json");
  await writeFile(
    modelsPath,
    JSON.stringify({
      providers: {
        "manual-service": {
          api: "openai-completions",
          baseUrl: "https://manual.example/v1",
          models: [{ id: "manual-model", contextWindow: 32000 }],
        },
      },
    }),
  );
  const afterManualEdit = await settings.get();
  const manualProvider = afterManualEdit.providers.find((item) => item.id === "manual-service");
  assert.equal(manualProvider?.baseUrl, "https://manual.example/v1");
  assert.equal(manualProvider?.hasKey, false);
  assert.equal(
    (await settings.modelRuntime()).getModel("manual-service", "manual-model")?.contextWindow,
    32000,
  );

  // 订阅认证使用 authRuntime + invalidateAuthCache，登录与退出均立即更新可用模型缓存
  const authRuntime = await settings.authRuntime();
  authRuntime.registerNativeProvider({
    ...openaiCodexProvider(),
    auth: {
      oauth: {
        name: "test",
        isSubscription: true,
        login: async () => ({
          type: "oauth",
          access: "sub-access",
          refresh: "sub-refresh",
          expires: Date.now() + 3_600_000,
        }),
        refresh: async (value) => value,
        toAuth: async (value) => ({ apiKey: value.access }),
      },
    },
  });
  const auth = new SubscriptionAuth(
    () => settings.authRuntime(),
    async () => {},
    () => settings.invalidateAuthCache(),
  );
  await auth.start("browser");
  await waitFor(async () => assert.equal((await auth.status()).connected, true));
  const codexModel = (await settings.availableModels()).find(
    (item) => item.provider === "openai-codex",
  );
  assert.ok(codexModel);
  await auth.logout();
  assert.equal((await auth.status()).connected, false);
  assert.equal(
    (await settings.availableModels()).some((item) => item.provider === "openai-codex"),
    false,
  );
  await assert.rejects(settings.credentialsFor(codexModel));
});
