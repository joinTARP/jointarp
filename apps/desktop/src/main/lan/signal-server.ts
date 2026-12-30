import { networkInterfaces } from "node:os";

import type { Server } from "bun";
import { z } from "zod";

import type { NativePeer } from "../online/native-peer";
import { signalSchema, type PeerSignal } from "../online/peer-signal";
import type { GuestTransport } from "../online/room-guest";

/**
 * 局域网通常有数十 MB/s 的可用带宽，往返延迟也低；2 MiB/s 的互联网默认值会让大模组首次同步明显变慢。
 * 8 MiB/s 低于常见 Wi-Fi 的实际吞吐，仍为同一 PeerConnection 上的游戏通道留出余量。
 */
export const LAN_RESOURCE_RATE = 8 * 1024 * 1024;
/** 一次性提交的 SDP 与全部候选；正常描述约数 KiB。 */
const MAX_SIGNAL_BODY = 128 * 1024;
/** 同时处于握手阶段（数据通道尚未全部打开）的连接上限。 */
const MAX_HANDSHAKES = 8;
/** 每分钟最多接受的信令请求数，与原挑战表上限一致。 */
const MAX_REQUESTS_PER_MINUTE = 64;
const GATHER_TIMEOUT_MS = 5_000;

/** 内网信令只交换一份候选已收集完毕的会话描述（SDP 内含全部本机候选）。 */
const signalBatchSchema = z.object({
  protocolVersion: z.literal(1),
  description: signalSchema.options[0],
});

function isPrivateIPv4(host: string) {
  const parts = host.split(".");
  if (parts.length !== 4 || parts.some((part) => !/^(0|[1-9]\d{0,2})$/.test(part) || +part > 255))
    return false;
  const [a, b] = parts.map(Number);
  return (
    a === 10 ||
    a === 127 ||
    (a === 192 && b === 168) ||
    (a === 172 && b! >= 16 && b! <= 31) ||
    (a === 169 && b === 254)
  );
}
/** 只接受私网 IPv4 与端口，返回信令入口的 HTTP 基础地址。 */
export function lanAddress(address: string) {
  const match = /^(\d+\.\d+\.\d+\.\d+):(\d{1,5})$/.exec(address.trim());
  if (!match || !isPrivateIPv4(match[1]!) || +match[2]! < 1 || +match[2]! > 65535)
    throw new Error("请输入内网 IPv4 地址和端口，例如 192.168.1.10:8765");
  return `http://${match[1]}:${+match[2]!}`;
}

async function readBounded(body: ReadableStream<Uint8Array> | null, limit: number) {
  if (!body) throw Error("信令为空");
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      size += next.value.length;
      if (size > limit) throw Error("信令超过大小上限");
      chunks.push(next.value);
    }
  } finally {
    void reader.cancel().catch(() => undefined);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
}

/** 等待本机候选收集完成，返回内含全部候选的描述，一次性交换（非 trickle）。 */
async function gathered(peer: NativePeer, signal?: AbortSignal) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let abort: (() => void) | undefined;
  try {
    return await Promise.race([
      peer.gatheredDescription(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(Error("收集本机连接候选超时")), GATHER_TIMEOUT_MS);
        abort = () => reject(signal?.reason);
        signal?.addEventListener("abort", abort, { once: true });
      }),
    ]);
  } finally {
    clearTimeout(timer);
    if (abort) signal?.removeEventListener("abort", abort);
  }
}

/** 内网房主的信令入口：只交换 WebRTC 描述与候选，游戏与资源全部走加密数据通道。 */
export class LanSignalServer {
  private readonly server: Server<undefined>;
  private readonly handshakes = new Set<NativePeer>();
  private readonly requests: number[] = [];
  private stopped = false;
  constructor(
    private readonly accept: (peer: NativePeer) => void,
    private readonly connections: () => number,
    private readonly maxConnections: number,
  ) {
    this.server = Bun.serve({
      hostname: "0.0.0.0",
      port: 0,
      maxRequestBodySize: MAX_SIGNAL_BODY,
      fetch: (request) => this.handle(request),
    });
  }
  get port() {
    return this.server.port!;
  }
  addresses() {
    return Object.values(networkInterfaces()).flatMap(
      (entries) =>
        entries
          ?.filter(
            (entry) => entry.family === "IPv4" && !entry.internal && isPrivateIPv4(entry.address),
          )
          .map((entry) => `${entry.address}:${this.port}`) ?? [],
    );
  }
  private async handle(request: Request): Promise<Response> {
    if (this.stopped) return new Response(null, { status: 410 });
    // 浏览器跨站请求必带 Origin；桌面客户端不发送，拒绝即可防止网页借访问者的浏览器发起握手。
    if (request.headers.has("origin")) return new Response(null, { status: 403 });
    if (new URL(request.url).pathname !== "/signal") return new Response(null, { status: 404 });
    if (request.method !== "POST") return new Response(null, { status: 405 });
    const now = Date.now();
    while (this.requests.length && this.requests[0]! <= now - 60_000) this.requests.shift();
    if (
      this.requests.length >= MAX_REQUESTS_PER_MINUTE ||
      this.handshakes.size >= MAX_HANDSHAKES ||
      this.connections() >= this.maxConnections
    )
      return new Response(null, { status: 429 });
    this.requests.push(now);
    let input: z.infer<typeof signalBatchSchema>;
    try {
      input = signalBatchSchema.parse(await readBounded(request.body, MAX_SIGNAL_BODY));
    } catch {
      return new Response(null, { status: 400 });
    }
    if (input.description.type !== "offer") return new Response(null, { status: 400 });
    const { NativePeer } = await import("../online/native-peer");
    if (this.stopped) return new Response(null, { status: 410 });
    const peer = new NativePeer({
      initiator: false,
      iceServers: [],
      resourceRate: LAN_RESOURCE_RATE,
      // 不逐条发送候选，收集完成后取内含全部候选的完整描述。
      onSignal: () => {},
    });
    this.handshakes.add(peer);
    const settle = () => this.handshakes.delete(peer);
    void Promise.all([peer.ready, peer.resourcesReady]).then(settle, settle);
    let answer: PeerSignal;
    try {
      peer.receiveSignal(input.description);
      answer = await gathered(peer);
    } catch {
      peer.close();
      return new Response(null, { status: 400 });
    }
    if (this.stopped || peer.isClosed) {
      peer.close();
      return new Response(null, { status: 410 });
    }
    this.accept(peer);
    return Response.json({ protocolVersion: 1, description: answer });
  }
  stop() {
    this.stopped = true;
    void this.server.stop(true);
    // 握手中的连接直接关闭；已建立的连接由房间按断开原因关闭。
    for (const peer of this.handshakes) peer.close();
  }
}

/** 访客侧内网建连：提交 offer 与全部候选，收到 answer 后等待加密数据通道打开。 */
export async function openLanPeer(address: string, signal: AbortSignal): Promise<GuestTransport> {
  const base = lanAddress(address);
  const { NativePeer } = await import("../online/native-peer");
  signal.throwIfAborted();
  const peer = new NativePeer({
    initiator: true,
    iceServers: [],
    resourceRate: LAN_RESOURCE_RATE,
    onSignal: () => {},
  });
  const abort = () => peer.close(signal.reason instanceof Error ? signal.reason : undefined);
  signal.addEventListener("abort", abort, { once: true });
  try {
    const offer = await gathered(peer, signal);
    let response: Response;
    try {
      response = await fetch(`${base}/signal`, {
        method: "POST",
        redirect: "error",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ protocolVersion: 1, description: offer }),
        signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
      });
    } catch (error) {
      signal.throwIfAborted();
      throw new Error("无法加入，请确认房主已开放内网联机", { cause: error });
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      throw new Error(
        response.status === 429
          ? "房间连接请求过多，请稍后重试"
          : "无法加入，请确认房主已开放内网联机",
      );
    }
    const reply = signalBatchSchema.parse(await readBounded(response.body, MAX_SIGNAL_BODY));
    if (reply.description.type !== "answer") throw Error("房主返回的连接信令无效");
    peer.receiveSignal(reply.description);
    return { peer, close: () => peer.close() };
  } catch (error) {
    peer.close();
    throw error;
  } finally {
    signal.removeEventListener("abort", abort);
  }
}
