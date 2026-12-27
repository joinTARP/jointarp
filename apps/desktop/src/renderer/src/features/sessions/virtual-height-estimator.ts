import type { ChatTimelineEntry } from "./chat-timeline";

type HeightBucket = "grouped" | "text" | "card" | "dice";

const defaults: Record<HeightBucket, number> = {
  grouped: 40,
  text: 120,
  card: 320,
  dice: 240,
};

const limits: Record<HeightBucket, readonly [number, number]> = {
  grouped: [24, 160],
  text: [48, 960],
  card: [120, 1200],
  dice: [120, 720],
};

function bucketFor(entry: ChatTimelineEntry): HeightBucket {
  if (entry.kind === "message") {
    if (entry.message.kind === "dice") return "dice";
    if (entry.message.kind === "card") return "card";
  }
  return entry.grouped ? "grouped" : "text";
}

/** 用已测量行高改善冷启动估算。真实 DOM 测量仍是最终值。 */
export class VirtualHeightEstimator {
  private readonly samples = new Map<HeightBucket, number[]>();
  private readonly estimates = new Map<HeightBucket, number>();

  estimate(entry: ChatTimelineEntry): number {
    const bucket = bucketFor(entry);
    const cached = this.estimates.get(bucket);
    if (cached !== undefined) return cached;
    const values = this.samples.get(bucket);
    if (!values?.length) return defaults[bucket];
    const sorted = values.slice().sort((a, b) => a - b);
    const middle = Math.floor(sorted.length / 2);
    const value = sorted.length % 2 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2;
    const [min, max] = limits[bucket];
    const estimate = Math.min(max, Math.max(min, Math.round(value)));
    this.estimates.set(bucket, estimate);
    return estimate;
  }

  record(entry: ChatTimelineEntry, height: number) {
    if (!Number.isFinite(height) || height <= 0) return;
    const bucket = bucketFor(entry);
    const [min, max] = limits[bucket];
    const value = Math.min(max, Math.max(min, height));
    const values = this.samples.get(bucket) ?? [];
    values.push(value);
    // 只保留最近样本，避免长时间运行后缓存无限增长。
    if (values.length > 31) values.splice(0, values.length - 31);
    this.samples.set(bucket, values);
    this.estimates.delete(bucket);
  }
}

export { bucketFor as virtualHeightBucket };
