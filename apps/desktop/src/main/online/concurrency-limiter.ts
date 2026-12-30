/** 先进先出的并发名额；排队中的请求可通过 AbortSignal 撤销。 */
export class ConcurrencyLimiter {
  private active = 0;
  private queue: Array<{
    resolve: () => void;
    onAbort?: () => void;
    signal?: AbortSignal;
  }> = [];
  constructor(private readonly limit: number) {}
  acquire(signal?: AbortSignal): Promise<() => void> {
    if (signal?.aborted)
      return Promise.reject(signal.reason ?? new DOMException("已取消", "AbortError"));
    if (this.active < this.limit) {
      this.active++;
      return Promise.resolve(this.createRelease());
    }
    return new Promise<() => void>((resolve, reject) => {
      const entry: (typeof this.queue)[number] = {
        resolve: () => {
          if (entry.onAbort) entry.signal?.removeEventListener("abort", entry.onAbort);
          resolve(this.createRelease());
        },
        signal,
      };
      if (signal) {
        entry.onAbort = () => {
          const index = this.queue.indexOf(entry);
          if (index !== -1) this.queue.splice(index, 1);
          reject(signal.reason ?? new DOMException("已取消", "AbortError"));
        };
        signal.addEventListener("abort", entry.onAbort, { once: true });
      }
      this.queue.push(entry);
    });
  }
  private createRelease() {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const next = this.queue.shift();
      if (next) next.resolve();
      else this.active--;
    };
  }
}
