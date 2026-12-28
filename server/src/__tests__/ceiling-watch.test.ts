import { expect, it, vi } from "vitest";
import type { Db } from "@paperclipai/db";
import type { Logger } from "pino";
import { peakContext, runCeilingWatchTick } from "../services/ceiling-watch.js";

it("pairs each reading with its own window, even across compaction", () => {
  const smallest = { usedTokens: 501, windowTokens: 500 };
  expect(peakContext([{ usedTokens: 900, windowTokens: 1000 }, smallest,
    { usedTokens: 10, windowTokens: 500 }])).toEqual(smallest);
  expect(peakContext([null, {}, { usedTokens: 1, windowTokens: 0 },
    { usedTokens: "42", windowTokens: 1 }])).toBeNull();
});

it("ignores billing totals and reports provider failures independently", async () => {
  const usageJson = { model: "provider/model", inputTokens: 500000 };
  const runs = [{ id: "a", usageJson }, { id: "b", usageJson },
    { id: "c", resultJson: { providerFailure: { providerCode: "ContextOverflowError" } } }];
  const events = [{ runId: "a", context: { usedTokens: 100, windowTokens: 100 } },
    { runId: "b", context: { usedTokens: 110, windowTokens: 100 } }];
  const select = vi.fn().mockReturnValueOnce({
    from: () => ({ where: () => ({ orderBy: () => ({ limit: () => runs }) }) }),
  }).mockReturnValueOnce({ from: () => ({ where: () => events }) });
  const logger = { info: vi.fn(), warn: vi.fn() };
  await runCeilingWatchTick({ select } as unknown as Db, logger as unknown as Logger);
  expect(logger.warn).toHaveBeenCalledTimes(2);
  expect(logger.info.mock.calls[0][0]).toMatchObject({
    withContext: 2, withoutContext: 1, overflowed: 1, overWindow: 1, maxOverflow: 10,
    perModel: { "provider/model": { runs: 2, exceeded: 1 } },
  });
});

import { randomUUID } from "node:crypto";
import { agents, companies, createDb, heartbeatRunEvents, heartbeatRuns } from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

it.skipIf(!(await getEmbeddedPostgresTestSupport()).supported)("reads persisted usage items only", async () => {
  const fixture = await startEmbeddedPostgresTestDatabase("ceiling-watch-");
  try {
    const db = createDb(fixture.connectionString);
    const companyId = randomUUID(), agentId = randomUUID(), runId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Context test", issuePrefix: "CTX" });
    await db.insert(agents).values({ id: agentId, companyId, name: "Tester", role: "engineer", adapterType: "opencode_local" });
    await db.insert(heartbeatRuns).values({ id: runId, companyId, agentId, status: "succeeded", finishedAt: new Date() });
    for (const [seq, kind] of ["usage", "other"].entries()) {
      const context = { usedTokens: 101 + seq, windowTokens: 100 };
      await db.insert(heartbeatRunEvents).values({ companyId, agentId, runId, seq: seq + 1,
        eventType: "item.completed", stream: "system", level: "info",
        payload: { prpEvent: { payload: { kind, usage: { context } } } } });
    }
    const logger = { info: vi.fn(), warn: vi.fn() };
    await runCeilingWatchTick(db, logger as unknown as Logger);
    expect(logger.info.mock.calls[0][0]).toMatchObject({ withContext: 1, maxOverflow: 1 });
  } finally {
    await fixture.cleanup();
  }
}, 60000);
