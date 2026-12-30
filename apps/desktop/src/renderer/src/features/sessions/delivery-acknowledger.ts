/** 未确认达到房主窗口（64 条）的四分之一时立即确认。 */
const ACK_BATCH = 16;
/** 已处理通知最迟在此时间后发出确认，避免空闲时房主窗口一直被占用。 */
const ACK_DELAY_MS = 100;

/**
 * 房主按累计序号释放发送额度，确认不必逐条往返。处理循环只登记已处理序号；
 * 任一时刻最多一个在途请求，在途期间的新序号并入下一次。
 */
export class DeliveryAcknowledger {
  private latest = 0;
  private sent = 0;
  private sending = false;
  private closed = false;
  private timer?: ReturnType<typeof setTimeout>;

  constructor(
    private readonly send: (sequence: number) => Promise<unknown>,
    private readonly fail: (error: unknown) => void,
  ) {}

  /** 通知已应用；序号由调用方保证连续递增。 */
  processed(sequence: number) {
    if (this.closed) return;
    this.latest = sequence;
    this.schedule();
  }

  close() {
    this.closed = true;
    clearTimeout(this.timer);
    this.timer = undefined;
  }

  private schedule() {
    if (this.sending || this.latest <= this.sent) return;
    if (this.latest - this.sent >= ACK_BATCH) this.flush();
    else this.timer ??= setTimeout(() => this.flush(), ACK_DELAY_MS);
  }

  private flush() {
    clearTimeout(this.timer);
    this.timer = undefined;
    if (this.closed || this.sending || this.latest <= this.sent) return;
    const sequence = this.latest;
    this.sending = true;
    this.send(sequence).then(
      () => {
        this.sending = false;
        this.sent = sequence;
        if (!this.closed) this.schedule();
      },
      (error: unknown) => {
        this.sending = false;
        if (!this.closed) this.fail(error);
      },
    );
  }
}
