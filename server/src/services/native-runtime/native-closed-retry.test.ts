import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  agents, applyPendingMigrations, companies, createDb, environmentLeases, environments,
  agentWakeupRequests, heartbeatRuns, issues, nativeRunFinalizations,
} from "@paperclipai/db";
import { resolveExternalTestDatabaseUrl } from "../../__tests__/helpers/external-test-database.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "../../__tests__/helpers/embedded-postgres.js";

const externalUrl = resolveExternalTestDatabaseUrl("PAPERCLIP_TEST_DATABASE_URL");
import { claimNativeSessionResumptions } from "./native-finalization-reconciler.js";
const available = externalUrl || (await getEmbeddedPostgresTestSupport()).supported;
describe.runIf(available)("closed local session retries", () => {
  let db: ReturnType<typeof createDb>;
  let temporary: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | undefined;
  beforeAll(async () => {
    if (externalUrl) await applyPendingMigrations(externalUrl);
    else temporary = await startEmbeddedPostgresTestDatabase("native-closed-retry-");
    db = createDb(externalUrl ?? temporary!.connectionString);
  }, 30_000);
  afterAll(async () => { await db?.$client.end(); await temporary?.cleanup(); });

  it.each(["done", "cancelled", "blocked", "active lease", "other wakeup", "new execution", "pending cleanup", "remote lease", "held coordinator"])(
    "settles only a detached closed retry — %s", async scenario => {
      const companyId = randomUUID(), agentId = randomUUID(), issueId = randomUUID(), runId = randomUUID();
      const wakeupRequestId = randomUUID(), past = new Date(Date.now() - 60_000);
      const status = ["cancelled", "blocked"].includes(scenario) ? scenario : "done";
      await db.insert(companies).values({ id: companyId, name: "Retry", issuePrefix: companyId.slice(0, 8) });
      await db.insert(agents).values({ id: agentId, companyId, name: "Writer", adapterType: "paperclip_runner" });
      await db.insert(issues).values({ id: issueId, companyId, title: "Draft", status });
      await db.insert(agentWakeupRequests).values({ id: wakeupRequestId, companyId, agentId, source: "assignment",
        status: "claimed", runId: scenario === "other wakeup" ? randomUUID() : runId });
      await db.insert(heartbeatRuns).values({ id: runId, companyId, agentId, issueId, nativeIssueId: issueId,
        runtimeMode: "native", status: "failed", nativePhase: "retryable_failure", wakeupRequestId,
        startedAt: past, finishedAt: past, errorCode: "native_session_interrupted" });
      if (scenario === "new execution") await db.update(issues).set({ executionRunId: runId }).where(eq(issues.id, issueId));
      const [env] = await db.select().from(environments).where(eq(environments.driver, "local"));
      await db.insert(environmentLeases).values({ companyId, issueId, heartbeatRunId: runId, environmentId: env!.id,
        provider: "local", providerLeaseId: randomUUID(), status: scenario === "active lease" ? "active" : "expired",
        leasePolicy: "ephemeral", cleanupStatus: "success" });
      if (scenario === "pending cleanup" || scenario === "remote lease") {
        await db.insert(environmentLeases).values({ companyId, issueId, heartbeatRunId: runId, environmentId: env!.id,
          provider: scenario === "remote lease" ? "daytona" : "local", providerLeaseId: randomUUID(),
          status: "expired", cleanupStatus: scenario === "pending cleanup" ? "failed" : "success" });
      }
      await db.insert(nativeRunFinalizations).values({ runId, companyId, issueId, phase: "retryable_failure",
        attempt: 1, leaseOwner: scenario === "held coordinator" ? "owner" : null, nextAttemptAt: past, recoveryState: "resuming_session", failureCode: "native_session_interrupted",
        failureDetail: { recoveryMode: "exact_checkpoint_resume" } });
      const claim = () => claimNativeSessionResumptions({ db, deferIneligible: false, runnerInstanceId: "test", runIds: [runId] });
      expect(await Promise.all([claim(), claim()])).toEqual([[], []]);
      const settle = scenario === "done" || scenario === "cancelled";
      const phase = settle ? "terminal_failure" : "retryable_failure";
      expect((await db.select().from(nativeRunFinalizations).where(eq(nativeRunFinalizations.runId, runId)))[0])
        .toMatchObject({ phase, nextAttemptAt: settle ? null : past, failureCode: "native_session_interrupted" });
      expect((await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, runId)))[0])
        .toMatchObject({ status: "failed", nativePhase: phase, finishedAt: past });
      expect((await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.id, wakeupRequestId)))[0])
        .toMatchObject({ status: settle ? "failed" : "claimed" });
      expect((await db.select().from(issues).where(eq(issues.id, issueId)))[0]?.status).toBe(status);
    });
});
