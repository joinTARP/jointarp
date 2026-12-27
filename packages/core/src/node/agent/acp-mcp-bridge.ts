import { randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";

import type { McpServer } from "@agentclientprotocol/sdk/unstable";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";

export interface AcpToolInvocation {
  readonly id: string;
  readonly name: string;
  readonly arguments: Record<string, unknown>;
}

export type AcpMcpToolsSource = readonly ToolDefinition[] | (() => readonly ToolDefinition[]);

export interface AcpMcpBridgeOptions {
  readonly tools: AcpMcpToolsSource;
  readonly onCall: (invocation: AcpToolInvocation) => Promise<unknown>;
}

export class AcpMcpBridge {
  private readonly token = randomUUID();
  private readonly server = createServer((request, response) => {
    void this.handle(request, response).catch(() =>
      writeJson(response, 500, errorResponse(null, "MCP bridge error")),
    );
  });
  private descriptorValue?: McpServer;

  constructor(private readonly options: AcpMcpBridgeOptions) {}

  private getTools(): readonly ToolDefinition[] {
    return typeof this.options.tools === "function" ? this.options.tools() : this.options.tools;
  }

  async start(): Promise<McpServer | undefined> {
    if (!this.getTools().length) return undefined;
    if (!this.descriptorValue) {
      await new Promise<void>((resolve, reject) => {
        this.server.once("error", reject);
        this.server.listen(0, "127.0.0.1", resolve);
      });
      const address = this.server.address();
      if (!address || typeof address === "string") throw new Error("MCP bridge failed to bind");
      this.descriptorValue = {
        type: "http",
        name: "tarp-tools",
        url: `http://127.0.0.1:${address.port}/mcp`,
        headers: [{ name: "Authorization", value: `Bearer ${this.token}` }],
      };
    }
    return this.descriptorValue;
  }

  async close(): Promise<void> {
    if (!this.server.listening) return;
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }

  private async handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    if (request.method !== "POST" || request.url !== "/mcp") {
      response.writeHead(405).end();
      return;
    }
    if (request.headers.authorization !== `Bearer ${this.token}`) {
      response.writeHead(401).end();
      return;
    }
    const body = JSON.parse(await readBody(request)) as {
      id?: unknown;
      method?: string;
      params?: any;
    };
    if (body.method === "initialize") {
      writeJson(response, 200, {
        jsonrpc: "2.0",
        id: body.id ?? null,
        result: {
          protocolVersion: "2025-06-18",
          capabilities: { tools: {} },
          serverInfo: { name: "tarp-tools", version: "0.1.0" },
        },
      });
      return;
    }
    if (body.method === "notifications/initialized") {
      response.writeHead(202).end();
      return;
    }
    if (body.method === "tools/list") {
      writeJson(response, 200, {
        jsonrpc: "2.0",
        id: body.id ?? null,
        result: {
          tools: this.getTools().map((tool) => ({
            name: tool.name,
            description: tool.description,
            inputSchema: tool.parameters,
          })),
        },
      });
      return;
    }
    if (body.method === "tools/call") {
      const name = body.params?.name;
      const tool = this.getTools().find((item) => item.name === name);
      if (!tool) {
        writeJson(response, 200, {
          jsonrpc: "2.0",
          id: body.id ?? null,
          result: { isError: true, content: [{ type: "text", text: "工具不存在" }] },
        });
        return;
      }
      const result = await this.options.onCall({
        id:
          name === "submit_message" && body.id != null
            ? "rpc:" + JSON.stringify(body.id)
            : randomUUID(),
        name,
        arguments: body.params?.arguments ?? {},
      });
      writeJson(response, 200, {
        jsonrpc: "2.0",
        id: body.id ?? null,
        result: toMcpResult(result),
      });
      return;
    }
    writeJson(
      response,
      200,
      errorResponse(body.id ?? null, `Unsupported MCP method: ${body.method ?? ""}`),
    );
  }
}

function toMcpResult(result: any): any {
  return {
    content: Array.isArray(result?.content)
      ? result.content.map((part: any) =>
          part.type === "text"
            ? { type: "text", text: String(part.text ?? "") }
            : part.type === "image"
              ? { type: "image", data: part.data, mimeType: part.mimeType }
              : { type: "text", text: JSON.stringify(part) },
        )
      : [{ type: "text", text: JSON.stringify(result) }],
    ...(result?.isError ? { isError: true } : {}),
  };
}

function errorResponse(id: unknown, message: string) {
  return { jsonrpc: "2.0", id, error: { code: -32601, message } };
}

function writeJson(response: ServerResponse, status: number, value: unknown): void {
  response.writeHead(status, { "content-type": "application/json" });
  response.end(JSON.stringify(value));
}

function readBody(request: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let body = "";
    request.setEncoding("utf8");
    request.on("data", (chunk: string) => {
      body += chunk;
      if (Buffer.byteLength(body) > 1_048_576) {
        request.destroy(new Error("MCP request too large"));
        reject(new Error("MCP request too large"));
      }
    });
    request.on("end", () => resolve(body));
    request.on("error", reject);
  });
}
