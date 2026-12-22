import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { Readable, Writable } from "node:stream";

import {
  client,
  ndJsonStream,
  methods,
  PROTOCOL_VERSION,
  type ClientConnection,
  type InitializeResponse,
  type McpServer,
  type PromptResponse,
  type RequestPermissionRequest,
  type RequestPermissionResponse,
  type SessionNotification,
} from "@agentclientprotocol/sdk/unstable";

export interface AcpAgentCommand {
  readonly command: string;
  readonly args?: readonly string[];
  readonly cwd: string;
  readonly env?: NodeJS.ProcessEnv;
}

export interface AcpConnectionHandlers {
  readonly onUpdate?: (notification: SessionNotification) => void;
  readonly onPermission?: (request: RequestPermissionRequest) => Promise<RequestPermissionResponse>;
}

export interface AcpDiscoveredModel {
  readonly id: string;
  readonly name: string;
  readonly contextWindow?: number;
  readonly reasoning?: boolean;
  readonly supportsFast?: boolean;
}

export class AcpClientConnection {
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly connection: ClientConnection;
  private handlers: AcpConnectionHandlers;
  private readonly initialized: Promise<InitializeResponse>;

  constructor(command: AcpAgentCommand, handlers: AcpConnectionHandlers = {}) {
    this.handlers = handlers;
    this.child = spawn(command.command, [...(command.args ?? [])], {
      cwd: command.cwd,
      env: { ...process.env, ...command.env },
      stdio: ["pipe", "pipe", "pipe"],
      shell: false,
      windowsHide: true,
    });
    this.child.stderr.resume();
    const stream = ndJsonStream(
      Writable.toWeb(this.child.stdin),
      Readable.toWeb(this.child.stdout) as unknown as ReadableStream<Uint8Array>,
    );
    const app = client({ name: "tarp" })
      .onNotification(methods.client.session.update, ({ params }) =>
        this.handlers.onUpdate?.(params),
      )
      .onRequest(
        methods.client.session.requestPermission,
        ({ params }) =>
          this.handlers.onPermission?.(params) ?? { outcome: { outcome: "cancelled" } },
      );
    this.connection = app.connect(stream);
    this.initialized = this.connection.agent.request(methods.agent.initialize, {
      protocolVersion: PROTOCOL_VERSION,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      clientInfo: { name: "tarp", title: "TARP", version: "0.1.0" },
    });
    void this.initialized.catch(() => undefined);
  }

  get closed(): boolean {
    return this.child.exitCode !== null || this.child.killed;
  }

  setHandlers(handlers: AcpConnectionHandlers): void {
    this.handlers = handlers;
  }

  async initialize(signal?: AbortSignal): Promise<InitializeResponse> {
    return withAbort(this.initialized, signal);
  }

  async newSession(cwd: string, signal: AbortSignal, mcpServers: McpServer[] = []): Promise<any> {
    return withAbort(
      this.connection.agent.request(methods.agent.session.new, { cwd, mcpServers }),
      signal,
    );
  }

  async resumeSession(
    sessionId: string,
    cwd: string,
    signal: AbortSignal,
    mcpServers: McpServer[] = [],
  ): Promise<any> {
    return withAbort(
      this.connection.agent.request(methods.agent.session.resume, { sessionId, cwd, mcpServers }),
      signal,
    );
  }

  async loadSession(
    sessionId: string,
    cwd: string,
    signal: AbortSignal,
    mcpServers: McpServer[] = [],
  ): Promise<any> {
    return withAbort(
      this.connection.agent.request(methods.agent.session.load, { sessionId, cwd, mcpServers }),
      signal,
    );
  }

  async setConfigOption(
    sessionId: string,
    configId: string,
    value: string,
    signal: AbortSignal,
  ): Promise<void> {
    await withAbort(
      this.connection.agent.request(methods.agent.session.setConfigOption, {
        sessionId,
        configId,
        value,
      }),
      signal,
    );
  }

  async prompt(sessionId: string, text: string, signal: AbortSignal): Promise<PromptResponse> {
    if (signal.aborted) {
      this.cancel(sessionId);
      throw new DOMException("The operation was aborted", "AbortError");
    }
    return withAbort(
      this.connection.agent.request(methods.agent.session.prompt, {
        sessionId,
        prompt: [{ type: "text", text }],
      }),
      signal,
      () => this.cancel(sessionId),
    );
  }

  /** ACP 将取消定义为通知，客户端无需等待一个响应。 */
  cancel(sessionId: string): void {
    try {
      this.connection.agent.notify(methods.agent.session.cancel, { sessionId });
    } catch {
      // 连接已关闭时，结束子进程仍会清理代理。
    }
  }

  async close(): Promise<void> {
    this.connection.close();
    if (!this.closed) {
      this.child.kill("SIGTERM");
      await Promise.race([onceExit(this.child), delay(1_500)]);
      if (!this.closed) this.child.kill("SIGKILL");
    }
  }
}

export async function discoverAcpModels(
  agent: AcpAgentCommand,
  options?: { readonly signal?: AbortSignal },
): Promise<readonly AcpDiscoveredModel[]> {
  const signal = options?.signal;
  signal?.throwIfAborted();
  const connection = new AcpClientConnection(agent);
  try {
    const initialize = await connection.initialize(signal);
    const advertised = parseAcpModels((initialize as any)?._meta?.modelState?.availableModels);
    if (advertised.length) return advertised;
    const session = await connection.newSession(agent.cwd, signal ?? new AbortController().signal);
    const explicit = parseAcpModels(session.models?.availableModels);
    if (explicit.length) return explicit;
    const modelOption = session.configOptions?.find(
      (item: any) => item.type === "select" && (item.category === "model" || item.id === "model"),
    );
    const effortOption = session.configOptions?.find(
      (item: any) =>
        item.type === "select" &&
        (item.category === "thought_level" || item.id === "thought_level"),
    );
    const models =
      modelOption?.options?.flatMap((item: any) => ("options" in item ? item.options : [item])) ??
      [];
    const efforts =
      effortOption?.options?.flatMap((item: any) => ("options" in item ? item.options : [item])) ??
      [];
    return models.flatMap((model: any) =>
      efforts.length
        ? efforts.map((effort: any) => ({
            id: `${model.value}-${effort.value}`,
            name: `${model.name} (${effort.name})`,
          }))
        : [{ id: model.value, name: model.name }],
    );
  } finally {
    await connection.close();
  }
}

export function parseAcpModels(value: unknown): AcpDiscoveredModel[] {
  if (!Array.isArray(value)) return [];
  const models = new Map<string, AcpDiscoveredModel>();
  for (const item of value) {
    if (typeof item?.modelId !== "string" || !item.modelId) continue;
    const metadata = item._meta ?? {};
    const contextWindows = Array.isArray(metadata.contextWindows)
      ? metadata.contextWindows.filter(
          (value: unknown): value is number => typeof value === "number",
        )
      : [];
    const contextWindow = Math.max(
      typeof metadata.totalContextTokens === "number" ? metadata.totalContextTokens : 0,
      ...contextWindows,
    );
    const supportsFast =
      Array.isArray(metadata.modelOptions) &&
      metadata.modelOptions.some(
        (option: unknown) =>
          typeof option === "object" &&
          option !== null &&
          (option as { id?: unknown }).id === "fast",
      );
    if (!models.has(item.modelId))
      models.set(item.modelId, {
        id: item.modelId,
        name: typeof item.name === "string" ? item.name : item.modelId,
        ...(contextWindow > 0 ? { contextWindow } : {}),
        ...(metadata.supportsReasoningEffort === true ? { reasoning: true } : {}),
        ...(supportsFast ? { supportsFast: true } : {}),
      });
  }
  return [...models.values()];
}

function onceExit(child: ChildProcessWithoutNullStreams): Promise<void> {
  if (child.exitCode !== null) return Promise.resolve();
  return new Promise((resolve) => child.once("exit", () => resolve()));
}

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

async function withAbort<T>(
  promise: Promise<T>,
  signal?: AbortSignal,
  onAbort?: () => void,
): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) {
    onAbort?.();
    throw new DOMException("The operation was aborted", "AbortError");
  }
  return new Promise<T>((resolve, reject) => {
    const abort = () => {
      onAbort?.();
      reject(new DOMException("The operation was aborted", "AbortError"));
    };
    signal.addEventListener("abort", abort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
  });
}
