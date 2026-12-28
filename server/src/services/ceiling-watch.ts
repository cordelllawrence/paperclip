import { and, desc, gte, inArray, isNotNull, sql } from "drizzle-orm";
import type { Logger } from "pino";
import type { Db } from "@paperclipai/db";
import { heartbeatRunEvents, heartbeatRuns } from "@paperclipai/db";

// Compare each observation with its own reported window. Run-level billing
// totals can span many requests, and agent profiles can change after a run.
export function peakContext(samples: unknown[]) {
  let peak: { usedTokens: number; windowTokens: number } | null = null;
  for (const sample of samples) {
    if (!sample || typeof sample !== "object") continue;
    const { usedTokens, windowTokens } = sample as Record<string, unknown>;
    if (typeof usedTokens !== "number" || !Number.isSafeInteger(usedTokens) || usedTokens < 0 ||
        typeof windowTokens !== "number" || !Number.isSafeInteger(windowTokens) || windowTokens <= 0) continue;
    if (!peak || usedTokens - windowTokens > peak.usedTokens - peak.windowTokens) {
      peak = { usedTokens, windowTokens };
    }
  }
  return peak;
}

function pickModel(usageJson: Record<string, unknown> | null | undefined): string {
  if (!usageJson || typeof usageJson !== "object") return "default";
  const m = (usageJson as { model?: unknown }).model ?? (usageJson as { provider?: unknown }).provider;
  return typeof m === "string" ? m : "default";
}

// The next request can fail before any usage is published.
function readContextOverflow(resultJson: unknown): {
  provider: string | null; nPromptTokens: number | null; nCtx: number | null; message: string | null;
} | null {
  if (!resultJson || typeof resultJson !== "object") return null;
  const pf = (resultJson as { providerFailure?: unknown }).providerFailure;
  if (!pf || typeof pf !== "object") return null;
  const providerCode = (pf as { providerCode?: unknown }).providerCode;
  if (providerCode !== "ContextOverflowError") return null;
  const message = (pf as { message?: unknown }).message;
  const provider = (pf as { provider?: unknown }).provider;
  // Parse "request (N tokens) exceeds the available context size (M tokens)".
  let nPromptTokens: number | null = null;
  let nCtx: number | null = null;
  if (typeof message === "string") {
    const m = message.match(/request \((\d+) tokens\) exceeds the available context size \((\d+) tokens\)/);
    if (m) { nPromptTokens = Number(m[1]); nCtx = Number(m[2]); }
  }
  return {
    provider: typeof provider === "string" ? provider : null,
    nPromptTokens: Number.isFinite(nPromptTokens as number) ? nPromptTokens : null,
    nCtx: Number.isFinite(nCtx as number) ? nCtx : null,
    message: typeof message === "string" ? message : null,
  };
}

export async function runCeilingWatchTick(db: Db, logger: Logger): Promise<void> {
  if (process.env.PAPERCLIP_CEILING_WATCH_DISABLED === "1") return;
  const lookbackMinutes = Number(process.env.PAPERCLIP_CEILING_WATCH_LOOKBACK_MIN ?? "90");
  const since = new Date(Date.now() - lookbackMinutes * 60 * 1000);
  const rows = await db
    .select({
      id: heartbeatRuns.id,
      companyId: heartbeatRuns.companyId,
      status: heartbeatRuns.status,
      finishedAt: heartbeatRuns.finishedAt,
      usageJson: heartbeatRuns.usageJson,
      resultJson: heartbeatRuns.resultJson,
    })
    .from(heartbeatRuns)
    .where(and(gte(heartbeatRuns.finishedAt, since), isNotNull(heartbeatRuns.finishedAt)))
    .orderBy(desc(heartbeatRuns.finishedAt))
    .limit(500);

  // Match the partial usage_item_run_idx predicate. Fetch only counters.
  const samples = new Map<string, unknown[]>();
  if (rows.length) {
    const events = await db.select({
      runId: heartbeatRunEvents.runId,
      context: sql<unknown>`${heartbeatRunEvents.payload} #> '{prpEvent,payload,usage,context}'`,
    }).from(heartbeatRunEvents).where(and(
      inArray(heartbeatRunEvents.runId, rows.map(row => row.id)),
      sql`${heartbeatRunEvents.eventType} = 'item.completed' and
          (${heartbeatRunEvents.payload} -> 'prpEvent' -> 'payload' ->> 'kind') = 'usage'`,
    ));
    for (const event of events) {
      const group = samples.get(event.runId) ?? [];
      group.push(event.context);
      samples.set(event.runId, group);
    }
  }

  let scanned = 0;
  let withContext = 0;
  let overWindow = 0;
  let maxOverflow = 0;
  let overflowed = 0;
  const perModel: Record<string, { runs: number; exceeded: number; maxTokensAtLowestHeadroom: number }> = Object.create(null);
  const perOverflowProvider: Record<string, number> = Object.create(null);
  for (const row of rows) {
    scanned++;

    // observed ContextOverflowError — the provider rejected the
    // next-turn prompt. Record even when usageJson is empty.
    const overflow = readContextOverflow(row.resultJson);
    if (overflow) {
      overflowed++;
      const key = overflow.provider ?? "unknown";
      perOverflowProvider[key] = (perOverflowProvider[key] ?? 0) + 1;
      logger.warn(
        {
          runId: row.id,
          companyId: row.companyId,
          provider: overflow.provider,
          nPromptTokens: overflow.nPromptTokens,
          nCtx: overflow.nCtx,
          overflowBy: overflow.nPromptTokens !== null && overflow.nCtx !== null
            ? overflow.nPromptTokens - overflow.nCtx : null,
        },
        "ceiling-watch: run died on provider ContextOverflowError",
      );
    }

    const peak = peakContext(samples.get(row.id) ?? []);
    if (!peak) continue;
    withContext++;
    const model = pickModel(row.usageJson);
    const { usedTokens: inputTokens, windowTokens: effective } = peak;
    const overflowBy = inputTokens - effective;
    const bucket = perModel[model] ?? (perModel[model] = { runs: 0, exceeded: 0, maxTokensAtLowestHeadroom: 0 });
    bucket.runs++;
    bucket.maxTokensAtLowestHeadroom = Math.max(bucket.maxTokensAtLowestHeadroom, inputTokens);
    if (overflowBy > 0) {
      bucket.exceeded++;
      overWindow++;
      if (overflowBy > maxOverflow) maxOverflow = overflowBy;
      logger.warn(
        { runId: row.id, companyId: row.companyId, model, inputTokens, effective, overflowBy },
        "ceiling-watch: usage exceeded reported context window",
      );
    }
  }
  logger.info(
    { scanned, withContext, withoutContext: scanned - withContext, overWindow, maxOverflow, perModel, overflowed, perOverflowProvider, lookbackMinutes },
    "ceiling-watch: tick complete",
  );
}

export function startCeilingWatch(db: Db, logger: Logger): () => void {
  if (process.env.PAPERCLIP_CEILING_WATCH_DISABLED === "1") {
    logger.info({}, "ceiling-watch: disabled by env");
    return () => {};
  }
  const everyMs = Number(process.env.PAPERCLIP_CEILING_WATCH_EVERY_MS ?? String(60 * 60 * 1000));
  const run = () => {
    runCeilingWatchTick(db, logger).catch((err) => {
      logger.warn({ err }, "ceiling-watch: tick failed");
    });
  };
  const bootTimer = setTimeout(run, 30_000);
  const interval = setInterval(run, everyMs);
  interval.unref?.();
  bootTimer.unref?.();
  logger.info({ everyMs }, "ceiling-watch: scheduled");
  return () => {
    clearTimeout(bootTimer);
    clearInterval(interval);
  };
}
