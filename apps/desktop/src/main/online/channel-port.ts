import type { DataChannel } from "node-datachannel";

/**
 * 单条 oRPC 消息上限。oRPC 事件流只承载 JSON，10 MiB 状态帧经 base64 后约 13.4 MiB，连同事件封装仍在上限内。
 */
export const MAX_MESSAGE = 16 * 1024 * 1024;
const MAX_QUEUE = 2 * MAX_MESSAGE;
/**
 * libdatachannel 单条 SCTP 消息默认上限为 256 KiB（`a=max-message-size`），装不下大消息，仍需分片。
 * 分片取 16 KiB：SCTP 未启用消息交错时，单条大消息会占住整个关联，小分片让游戏与资源通道交替发送。
 */
const FRAGMENT = 16 * 1024;
const DRAIN_THRESHOLD = 256 * 1024;
const DRAIN_TIMEOUT_MS = 5_000;
const BINARY = 0b01;
const FINAL = 0b10;

/**
 * 可靠有序数据通道上的 oRPC MessagePort。SCTP 已保留消息边界，每条通道消息为
 * 1 字节标志（bit0：0 为 UTF-8 文本、1 为二进制；bit1：末片）加至多 16 KiB 正文；
 * 接收端把连续分片拼成一条消息。非法标志、分片类型不一致、超限或在中途关闭都会关闭通道。
 * `rate`（字节/秒）用于资源通道限速。
 */
export class ChannelPort extends EventTarget {
  private closed = false;
  private queue: Array<{ kind: number; bytes: Buffer }> = [];
  private queued = 0;
  private sending = false;
  private partial: Buffer[] = [];
  private partialBytes = 0;
  private partialKind?: number;
  private nextSend = 0;
  private readonly drainWaiters = new Set<() => void>();
  private readonly lowBufferEvents: boolean;
  constructor(
    private readonly channel: DataChannel,
    private readonly rate?: number,
  ) {
    super();
    this.lowBufferEvents =
      typeof channel.setBufferedAmountLowThreshold === "function" &&
      typeof channel.onBufferedAmountLow === "function";
    if (this.lowBufferEvents) {
      channel.setBufferedAmountLowThreshold(DRAIN_THRESHOLD - 1);
      channel.onBufferedAmountLow(() => this.wakeDrain());
    }
    channel.onMessage((message) => {
      if (this.closed) return;
      try {
        this.receive(message);
      } catch (error) {
        this.close(error);
      }
    });
    channel.onClosed(() =>
      this.close(Error(this.partialKind === undefined ? "数据通道关闭" : "联机消息被截断")),
    );
    channel.onError((message) => this.close(Error(message)));
  }
  get isClosed() {
    return this.closed;
  }
  postMessage(data: string | Uint8Array) {
    if (this.closed) throw Error("P2P 数据流已关闭");
    const bytes = Buffer.from(data as Uint8Array);
    if (bytes.length > MAX_MESSAGE || this.queued + bytes.length > MAX_QUEUE) {
      const error = Error("联机消息或发送队列超过上限");
      this.close(error);
      throw error;
    }
    this.queue.push({ kind: typeof data === "string" ? 0 : BINARY, bytes });
    this.queued += bytes.length;
    void this.flush().catch((error) => this.close(error));
  }
  private async flush() {
    if (this.sending) return;
    this.sending = true;
    try {
      while (!this.closed && this.queue.length) {
        const { kind, bytes } = this.queue[0]!;
        let offset = 0;
        // 空消息同样发送一片，只携带末片标志。
        do {
          await this.writable();
          if (this.closed) return;
          const end = Math.min(offset + FRAGMENT, bytes.length);
          const fragment = Buffer.allocUnsafe(end - offset + 1);
          fragment[0] = kind | (end === bytes.length ? FINAL : 0);
          bytes.copy(fragment, 1, offset, end);
          if (!this.channel.isOpen()) throw Error("数据通道不可用");
          // libdatachannel 返回 false 也可能表示消息已入队，不能再次发送。
          this.channel.sendMessageBinary(fragment);
          if (this.rate)
            this.nextSend =
              Math.max(performance.now(), this.nextSend) + (fragment.length / this.rate) * 1000;
          offset = end;
        } while (offset < bytes.length);
        this.queue.shift();
        this.queued -= bytes.length;
      }
    } finally {
      this.sending = false;
    }
  }
  /** 等待发送缓冲回落与限速间隔；超过 5 秒仍不可写视为连接失效。 */
  private async writable() {
    const deadline = performance.now() + DRAIN_TIMEOUT_MS;
    while (!this.closed) {
      const now = performance.now();
      const congested = this.channel.bufferedAmount() >= DRAIN_THRESHOLD;
      const throttle = this.nextSend - now;
      if (!congested && throttle <= 0) return;
      if (deadline <= now) throw Error("数据通道发送超时");
      // 没有低水位事件的通道退回 5 ms 轮询。
      const wait = congested ? (this.lowBufferEvents ? Number.POSITIVE_INFINITY : 5) : throttle;
      await this.waitDrain(Math.min(deadline - now, wait));
    }
  }
  private wakeDrain() {
    for (const wake of [...this.drainWaiters]) wake();
  }
  private waitDrain(delayMs: number) {
    return new Promise<void>((resolve) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const finish = () => {
        if (timer !== undefined) clearTimeout(timer);
        this.drainWaiters.delete(finish);
        resolve();
      };
      this.drainWaiters.add(finish);
      if (this.closed) return finish();
      if (Number.isFinite(delayMs)) timer = setTimeout(finish, Math.max(1, Math.ceil(delayMs)));
    });
  }
  private receive(message: string | Buffer | ArrayBuffer) {
    if (typeof message === "string") throw Error("数据通道需要二进制消息");
    const data = Buffer.isBuffer(message) ? message : Buffer.from(message);
    if (!data.length) throw Error("非法联机消息");
    const flags = data[0]!;
    if (flags & ~(BINARY | FINAL)) throw Error("非法联机消息标志");
    const kind = flags & BINARY;
    if (this.partialKind !== undefined && this.partialKind !== kind)
      throw Error("联机消息分片类型不一致");
    const payload = data.subarray(1);
    if (this.partialBytes + payload.length > MAX_MESSAGE) throw Error("联机消息超过上限");
    this.partialKind = kind;
    this.partial.push(payload);
    this.partialBytes += payload.length;
    if (!(flags & FINAL)) return;
    // 末片到达后只拼接一次，结果不与通道缓冲共享内存。
    const body = new Uint8Array(this.partialBytes);
    let offset = 0;
    for (const part of this.partial) {
      body.set(part, offset);
      offset += part.length;
    }
    this.partial = [];
    this.partialBytes = 0;
    this.partialKind = undefined;
    this.dispatchEvent(
      new MessageEvent("message", { data: kind ? body : Buffer.from(body.buffer).toString() }),
    );
  }
  /** 关闭通道；原因仅供调用方记录，不发送给对端。 */
  close(_reason?: unknown) {
    if (this.closed) return;
    this.closed = true;
    this.queue = [];
    this.queued = 0;
    this.partial = [];
    this.partialBytes = 0;
    this.partialKind = undefined;
    this.wakeDrain();
    try {
      this.channel.close();
    } catch {
      // 通道可能已由原生端关闭。
    }
    this.dispatchEvent(new Event("close"));
  }
}
