import { expect, test } from "bun:test";

import type { Model } from "@earendil-works/pi-ai";
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";

import { createFastModelRuntime, supportsFastServiceTier } from "./pi-runtime";

function makeModel(api: string, reasoning = true): Model<any> {
  return {
    id: "test-model",
    name: "Test Model",
    api,
    provider: "test",
    baseUrl: "https://example.com/v1",
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    reasoning,
    contextWindow: 128_000,
    maxTokens: 4_096,
  };
}

test("supportsFastServiceTier 仅匹配 openai-responses 与 openai-codex-responses", () => {
  expect(supportsFastServiceTier("openai-responses")).toBe(true);
  expect(supportsFastServiceTier("openai-codex-responses")).toBe(true);
  expect(supportsFastServiceTier("openai-completions")).toBe(false);
  expect(supportsFastServiceTier("anthropic-messages")).toBe(false);
  expect(supportsFastServiceTier("google-generative-ai")).toBe(false);
});

test("createFastModelRuntime 仅为主会话的 OpenAI Responses / Codex 请求透传 serviceTier: priority", () => {
  const calls: Array<{ method: string; api: string; options: any }> = [];
  const base = {
    stream: (model: Model<any>, _context: any, options: any) => {
      calls.push({ method: "stream", api: model.api, options });
      return "stream-result";
    },
    streamSimple: (model: Model<any>, _context: any, options: any) => {
      calls.push({ method: "streamSimple", api: model.api, options });
      return "simple-result";
    },
  } as unknown as ModelRuntime;

  const wrapped = createFastModelRuntime(base, "sess-main");
  const context = { messages: [] };
  const transformHeaders = async (headers: Record<string, string>) => headers;

  expect(
    wrapped.streamSimple(makeModel("openai-responses"), context, {
      sessionId: "sess-main",
      reasoning: "high",
      transformHeaders,
    } as any),
  ).toBe("stream-result" as any);
  expect(
    wrapped.streamSimple(makeModel("openai-codex-responses"), context, {
      sessionId: "sess-main",
      reasoning: "off",
    } as any),
  ).toBe("stream-result" as any);
  // 摘要压缩等非主会话请求走标准 streamSimple
  expect(
    wrapped.streamSimple(makeModel("openai-responses"), context, {
      cacheRetention: "none",
    } as any),
  ).toBe("simple-result" as any);
  // 不支持 serviceTier 的 API 安全忽略并走标准 streamSimple
  expect(
    wrapped.streamSimple(makeModel("anthropic-messages"), context, {
      sessionId: "sess-main",
    } as any),
  ).toBe("simple-result" as any);
  expect(
    wrapped.streamSimple(makeModel("openai-completions"), context, {
      sessionId: "sess-main",
    } as any),
  ).toBe("simple-result" as any);

  expect(calls[0]).toMatchObject({
    method: "stream",
    api: "openai-responses",
    options: {
      serviceTier: "priority",
      reasoningEffort: "high",
      transformHeaders,
    },
  });
  expect(calls[1]).toMatchObject({
    method: "stream",
    api: "openai-codex-responses",
    options: {
      serviceTier: "priority",
      reasoningEffort: "none",
    },
  });
  expect(calls[2]).toMatchObject({ method: "streamSimple", api: "openai-responses" });
  expect(calls[3]).toMatchObject({ method: "streamSimple", api: "anthropic-messages" });
  expect(calls[4]).toMatchObject({ method: "streamSimple", api: "openai-completions" });
});
