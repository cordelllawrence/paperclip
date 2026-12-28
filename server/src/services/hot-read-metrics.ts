import type { Logger } from "pino";

/**
 * Per-process hot-read probe. Caller wraps an async DB-touching function and
 * the runner records duration. On a scheduled interval the module logs a
 * per-name summary (count, p50, p95, max) to the pino stream — same place
 * every other service logs, same stdout that docker captures.
 *
 * This is pre-action evidence for the "cache things that are actually hot"
 * question. Before adding memoization or widening cache eligibility, we want
 * the histogram first; this module is the histogram.
 *
 * Fire-and-forget. Kill-switch: PAPERCLIP_HOT_READ_METRICS_DISABLED=1.
 * Cadence: PAPERCLIP_HOT_READ_METRICS_EVERY_MS, default 15 min.
 * Rolling window: PAPERCLIP_HOT_READ_METRICS_WINDOW_MS, default 15 min.
 * Each rolling window holds up to 1,024 samples per name (ring buffer) to
 * cap memory in a hot hour.
 */

type Sample = { t: number; durationMs: number };
type Bucket = { samples: Sample[]; head: number; count: number };

const MAX_SAMPLES_PER_NAME = 1_024;
const buckets = new Map<string, Bucket>();

export function recordHotRead(name: string, durationMs: number): void {
  if (process.env.PAPERCLIP_HOT_READ_METRICS_DISABLED === "1") return;
  let bucket = buckets.get(name);
  if (!bucket) {
    bucket = { samples: new Array(MAX_SAMPLES_PER_NAME), head: 0, count: 0 };
    buckets.set(name, bucket);
  }
  bucket.samples[bucket.head] = { t: Date.now(), durationMs };
  bucket.head = (bucket.head + 1) % MAX_SAMPLES_PER_NAME;
  if (bucket.count < MAX_SAMPLES_PER_NAME) bucket.count++;
}

/** Wrap an async read; records duration whether it resolves or throws. */
export async function measureHotRead<T>(name: string, read: () => Promise<T>): Promise<T> {
  const start = performance.now();
  try {
    return await read();
  } finally {
    recordHotRead(name, performance.now() - start);
  }
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length));
  return sorted[idx] ?? 0;
}

function collectSummary(nowMs: number, windowMs: number) {
  const out: Record<string, { count: number; p50: number; p95: number; max: number }> = {};
  const cutoff = nowMs - windowMs;
  for (const [name, bucket] of buckets) {
    const durations: number[] = [];
    for (let i = 0; i < bucket.count; i++) {
      const sample = bucket.samples[i];
      if (sample && sample.t >= cutoff) durations.push(sample.durationMs);
    }
    if (durations.length === 0) continue;
    durations.sort((a, b) => a - b);
    out[name] = {
      count: durations.length,
      p50: Number(percentile(durations, 50).toFixed(2)),
      p95: Number(percentile(durations, 95).toFixed(2)),
      max: Number((durations[durations.length - 1] ?? 0).toFixed(2)),
    };
  }
  return out;
}

export function startHotReadMetrics(logger: Logger): () => void {
  if (process.env.PAPERCLIP_HOT_READ_METRICS_DISABLED === "1") {
    logger.info({}, "hot-read-metrics: disabled by env");
    return () => {};
  }
  const everyMs = Number(process.env.PAPERCLIP_HOT_READ_METRICS_EVERY_MS ?? String(15 * 60 * 1000));
  const windowMs = Number(process.env.PAPERCLIP_HOT_READ_METRICS_WINDOW_MS ?? String(15 * 60 * 1000));
  const run = () => {
    try {
      const summary = collectSummary(Date.now(), windowMs);
      const names = Object.keys(summary);
      if (names.length === 0) {
        logger.info({ windowMs }, "hot-read-metrics: window had no samples");
        return;
      }
      logger.info({ summary, windowMs, nameCount: names.length }, "hot-read-metrics: window summary");
    } catch (err) {
      logger.warn({ err }, "hot-read-metrics: summary emit failed");
    }
  };
  const bootTimer = setTimeout(run, 60_000);
  const interval = setInterval(run, everyMs);
  interval.unref?.();
  bootTimer.unref?.();
  logger.info({ everyMs, windowMs }, "hot-read-metrics: scheduled");
  return () => {
    clearTimeout(bootTimer);
    clearInterval(interval);
  };
}
