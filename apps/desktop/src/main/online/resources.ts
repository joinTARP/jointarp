import { randomUUID } from "node:crypto";

import { os, ORPCError, type RouterClient } from "@orpc/server";
import { z } from "zod";

const MAX_OPEN_HANDLES = 4;
const MAX_INFLIGHT_READS = 8;
const CLIENT_PREFETCH_WINDOW = 4;
const CHUNK_SIZE = 256 * 1024;
const HANDLE_IDLE_TIMEOUT_MS = 30_000;

const resourceInput = z.object({
  path: z.string().min(1).max(4096),
  method: z.enum(["GET", "HEAD"]),
  etag: z.string().max(256).optional(),
  gzip: z.boolean().optional(),
});
const handleInput = z.object({ id: z.string().uuid() });
const procedure = os.$context<object>();

/** 房主侧按路径分派的资源处理函数；路径含查询串，结果沿用 HTTP 状态码与响应头语义。 */
export type ResourceHandler = (
  path: string,
  options: { method: "GET" | "HEAD"; etag?: string; gzip?: boolean },
) => Promise<Response>;

/** 按客户端读取节奏发送资源，避免大文件一次灌满 RPC 队列。 */
export function resourceRouter(handle: ResourceHandler, authorize: () => void) {
  type Handle = {
    reader: ReadableStreamDefaultReader<Uint8Array>;
    pending: Uint8Array;
    timer: ReturnType<typeof setTimeout>;
    reads: number;
    tail: Promise<void>;
    done: boolean;
  };
  const handles = new Map<string, Handle>();
  let opening = 0;
  let stopped = false;
  const close = (id: string) => {
    const handle = handles.get(id);
    if (!handle) return;
    handles.delete(id);
    clearTimeout(handle.timer);
    void handle.reader.cancel().catch(() => undefined);
  };
  const router = {
    open: procedure.input(resourceInput).handler(async ({ input }) => {
      authorize();
      if (stopped) throw new ORPCError("PRECONDITION_FAILED");
      if (
        !/^\/(module|media)\//.test(input.path) ||
        input.path.includes("\\") ||
        input.path.includes("#")
      )
        throw new ORPCError("FORBIDDEN");
      if (handles.size + opening >= MAX_OPEN_HANDLES) throw new ORPCError("TOO_MANY_REQUESTS");
      opening++;
      try {
        const response = await handle(input.path, {
          method: input.method,
          etag: input.etag,
          gzip: input.gzip,
        });
        if (stopped) {
          await response.body?.cancel();
          throw new ORPCError("PRECONDITION_FAILED");
        }
        const id = randomUUID();
        const body = input.method === "HEAD" ? null : response.body;
        if (!body) await response.body?.cancel();
        if (body) {
          const handle: Handle = {
            reader: body.getReader(),
            pending: new Uint8Array(),
            timer: setTimeout(() => close(id), HANDLE_IDLE_TIMEOUT_MS),
            reads: 0,
            tail: Promise.resolve(),
            done: false,
          };
          handles.set(id, handle);
        }
        return {
          id: body ? id : null,
          status: response.status,
          headers: Object.fromEntries(response.headers),
        };
      } finally {
        opening--;
      }
    }),
    read: procedure.input(handleInput).handler(async ({ input }) => {
      authorize();
      const handle = handles.get(input.id);
      if (!handle || handle.reads >= MAX_INFLIGHT_READS)
        throw new ORPCError("PRECONDITION_FAILED", { message: "资源读取已失效" });
      handle.reads++;
      const previous = handle.tail;
      let release!: () => void;
      handle.tail = new Promise<void>((resolve) => {
        release = resolve;
      });
      try {
        await previous;
        authorize();
        if (stopped || handles.get(input.id) !== handle) throw new ORPCError("PRECONDITION_FAILED");
        clearTimeout(handle.timer);
        handle.timer = setTimeout(() => close(input.id), HANDLE_IDLE_TIMEOUT_MS);
        if (handle.done) return { data: new Blob(), done: true };
        const chunks: Uint8Array[] = [];
        let size = 0;
        let done = false;
        while (size < CHUNK_SIZE) {
          if (!handle.pending.length) {
            const next = await handle.reader.read();
            if (next.done) {
              done = true;
              handle.done = true;
              break;
            }
            handle.pending = next.value;
          }
          const count = Math.min(handle.pending.length, CHUNK_SIZE - size);
          chunks.push(handle.pending.subarray(0, count));
          handle.pending = handle.pending.subarray(count);
          size += count;
        }
        return { data: new Blob(chunks as BlobPart[]), done };
      } catch (error) {
        close(input.id);
        throw error;
      } finally {
        handle.reads--;
        release();
      }
    }),
    close: procedure.input(handleInput).handler(({ input }) => {
      authorize();
      close(input.id);
    }),
  };
  return {
    router,
    close: () => {
      stopped = true;
      for (const id of handles.keys()) close(id);
    },
  };
}

type ResourceClient = RouterClient<ReturnType<typeof resourceRouter>["router"]>;
export async function fetchResource(
  client: ResourceClient,
  path: string,
  options: RequestInit,
): Promise<Response> {
  const signal = options.signal ?? undefined;
  signal?.throwIfAborted();
  const method = options.method ?? "GET";
  if (method !== "GET" && method !== "HEAD") throw Error("资源请求方法无效");
  const requestHeaders = new Headers(options.headers);
  const response = await client.open(
    {
      path,
      method,
      etag: requestHeaders.get("If-None-Match") ?? undefined,
      gzip: /\bgzip\b/.test(requestHeaders.get("Accept-Encoding") ?? ""),
    },
    { signal },
  );
  const id = response.id;
  const headers = new Headers(response.headers);
  const compressed = headers.get("Content-Encoding") === "gzip";
  // 与 HTTP 客户端一致：调用方拿到解压后的正文，容量与哈希按原文校验。
  if (compressed) {
    headers.delete("Content-Encoding");
    headers.delete("Content-Length");
  }
  if (!id) return new Response(null, { status: response.status, headers });
  let ended = false;
  let eof = false;
  type Chunk = Awaited<ReturnType<ResourceClient["read"]>>;
  const pending: Promise<{ chunk: Chunk } | { error: unknown }>[] = [];
  const fill = () => {
    while (!ended && !eof && pending.length < CLIENT_PREFETCH_WINDOW) {
      pending.push(
        client.read({ id }, { signal }).then(
          (chunk) => {
            if (chunk.done) eof = true;
            return { chunk };
          },
          (error: unknown) => ({ error }),
        ),
      );
    }
  };
  const close = () => {
    if (ended) return;
    ended = true;
    pending.length = 0;
    signal?.removeEventListener("abort", aborted);
    void client.close({ id }, { signal: AbortSignal.timeout(2000) }).catch(() => undefined);
  };
  let streamController: ReadableStreamDefaultController<Uint8Array>;
  const aborted = () => {
    if (!ended) {
      close();
      streamController.error(signal?.reason ?? Error("资源请求已取消"));
    }
  };
  const body = new ReadableStream<Uint8Array>(
    {
      start(controller) {
        streamController = controller;
        signal?.addEventListener("abort", aborted, { once: true });
        if (signal?.aborted) aborted();
      },
      async pull(controller) {
        if (ended) return;
        try {
          fill();
          const result = await pending.shift()!;
          if ("error" in result) throw result.error;
          const chunk = result.chunk;
          if (ended) return;
          if (!chunk.done) fill();
          if (chunk.data.size > 0) {
            const bytes = await chunk.data.bytes();
            if (ended) return;
            if (bytes.length) controller.enqueue(bytes);
          }
          if (chunk.done) {
            close();
            controller.close();
          }
        } catch (error) {
          if (!ended) {
            close();
            controller.error(error);
          }
        }
      },
      cancel: close,
    },
    { highWaterMark: 0 },
  );
  const decoded = compressed
    ? (body as ReadableStream<Uint8Array<ArrayBuffer>>).pipeThrough(new DecompressionStream("gzip"))
    : body;
  return new Response(decoded, {
    status: response.status,
    headers,
  });
}
