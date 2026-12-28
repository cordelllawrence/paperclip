import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq, sql } from "drizzle-orm";
import type { Logger } from "pino";
import { expect, it, vi } from "vitest";
import { agents, companies, createDb, executionWorkspaces, heartbeatRunEvents, heartbeatRuns,
  issueComments, issues, issueThreadInteractions, issueWorkProducts } from "@paperclipai/db";
import { startRecoveryPostgres } from "./helpers/recovery-postgres.js";
import { runGapWatchTick } from "../services/gap-watch.js";
import { materializeIsolatedTaskDirectory } from "../services/isolated-task-directory.js";

it("rebuilds the watcher from configuration and registers only matching task directories once", async () => {
  const temp = await startRecoveryPostgres("gap-watch-");
  const home = await mkdtemp(join(tmpdir(), "gap-watch-home-"));
  try {
    const db = createDb(temp.connectionString);
    const logger = { info: vi.fn(), warn: vi.fn() } as unknown as Logger;
    vi.stubEnv("PAPERCLIP_HOME", home);
    vi.stubEnv("PAPERCLIP_INSTANCE_ID", "new-instance");
    vi.stubEnv("PAPERCLIP_GAP_WATCH_DISABLED", undefined);
    vi.stubEnv("PAPERCLIP_WORKSPACE_HARVEST_DISABLED", undefined);
    const companyId = randomUUID(), agentId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "New", issuePrefix: "NEW" });
    await db.insert(agents).values({ id: agentId, companyId, name: "Worker", adapterType: "paperclip_runner" });
    for (const kind of ["legacy", "retry", "replaced", "blocked", "done", "cancelled"]) {
      const issueId = randomUUID(), workspaceId = randomUUID(), runId = randomUUID();
      const cwd = await materializeIsolatedTaskDirectory({ companyId, issueId,
        attemptId: kind === "retry" ? randomUUID() : undefined });
      await writeFile(join(cwd, kind + ".md"), "draft");
      await db.insert(issues).values({ id: issueId, companyId, title: kind, status: kind === "done" || kind === "cancelled" ? kind : "todo" });
      await db.insert(executionWorkspaces).values({ id: workspaceId, companyId, sourceIssueId: issueId,
        mode: kind === "retry" ? "isolated_workspace" : "shared_workspace", strategyType: "project_primary", name: kind, cwd });
      await db.update(issues).set({ executionWorkspaceId: workspaceId }).where(eq(issues.id, issueId));
      await db.insert(heartbeatRuns).values({ id: runId, companyId, agentId, issueId, scopeKind: "issue",
        status: "succeeded", finishedAt: new Date(), contextSnapshot: { executionWorkspaceId: kind === "replaced" ? randomUUID() : workspaceId } });
      await db.insert(heartbeatRunEvents).values({ runId, companyId, agentId, seq: 1, eventType: "run.result.proposed",
        payload: { prpEvent: { payload: { reportedWorkDisposition: kind === "blocked" ? "blocked" : "done" } } } });
    }
    vi.stubEnv("PAPERCLIP_GAP_WATCH_MODE", "observe");
    vi.stubEnv("PAPERCLIP_WORKSPACE_HARVEST_ENABLED", "1");
    await runGapWatchTick(db, logger);
    expect(await db.select().from(issueComments)).toHaveLength(0);
    expect(await db.select().from(issueWorkProducts)).toHaveLength(0);
    vi.stubEnv("PAPERCLIP_GAP_WATCH_MODE", "annotate");
    vi.stubEnv("PAPERCLIP_WORKSPACE_HARVEST_ENABLED", undefined);
    await runGapWatchTick(db, logger);
    expect(await db.select().from(issueComments)).toHaveLength(3);
    expect(await db.select().from(issueWorkProducts)).toHaveLength(0);
    vi.stubEnv("PAPERCLIP_WORKSPACE_HARVEST_ENABLED", "1");
    await runGapWatchTick(db, logger);
    await runGapWatchTick(db, logger);
    expect(await db.select().from(issueComments)).toHaveLength(3);
    const products = await db.select().from(issueWorkProducts);
    expect(products.map(p => p.title).sort()).toEqual(["done.md", "legacy.md", "retry.md"]);
    expect(products.every(p => p.reviewState === "pending_auto_harvest" && p.executionWorkspaceId)).toBe(true);
  } finally {
    vi.unstubAllEnvs();
    await temp.cleanup();
    await rm(home, { recursive: true, force: true });
  }
}, 120_000);

it("keeps closed tasks quiet while reporting interrupted work and unanswered questions on open tasks", async () => {
  const temp = await startRecoveryPostgres("gap-watch-closed-");
  try {
    const db = createDb(temp.connectionString);
    const logger = { info: vi.fn(), warn: vi.fn() } as unknown as Logger;
    vi.stubEnv("PAPERCLIP_GAP_WATCH_DISABLED", undefined);
    vi.stubEnv("PAPERCLIP_GAP_WATCH_MODE", "annotate");
    vi.stubEnv("PAPERCLIP_GAP_WATCH_PATTERN_D_MIN_MS", "1000");
    vi.stubEnv("PAPERCLIP_GAP_WATCH_PATTERN_F_MIN_MIN", "1");
    const companyId = randomUUID(), agentId = randomUUID(), openId = randomUUID();
    const earlier = new Date(Date.now() - 180_000);
    await db.insert(companies).values({ id: companyId, name: "Watch", issuePrefix: "WCH" });
    await db.insert(agents).values({ id: agentId, companyId, name: "Worker", adapterType: "paperclip_runner" });
    for (const status of ["cancelled", "done", "blocked"]) {
      const issueId = status === "blocked" ? openId : randomUUID();
      await db.insert(issues).values({ id: issueId, companyId, title: status, status });
      await db.insert(issueThreadInteractions).values({ companyId, issueId, kind: "ask_user_questions",
        createdAt: earlier, payload: sql`'{"version":1,"questionSet":[]}'::jsonb` });
      for (const outcome of ["succeeded", "cancelled"]) {
        const runId = randomUUID();
        await db.insert(heartbeatRuns).values({ id: runId, companyId, agentId, issueId, scopeKind: "issue",
          status: outcome, startedAt: earlier, finishedAt: new Date() });
        if (outcome === "succeeded") await db.insert(heartbeatRunEvents).values({
          runId, companyId, agentId, seq: 1, eventType: "run.result.proposed",
          payload: { prpEvent: { payload: { reportedWorkDisposition: "done" } } },
        });
      }
    }
    await runGapWatchTick(db, logger);
    await runGapWatchTick(db, logger);
    const comments = await db.select().from(issueComments).where(eq(issueComments.companyId, companyId));
    expect(comments.map(c => c.issueId)).toEqual([openId, openId, openId]);
  } finally {
    vi.unstubAllEnvs();
    await temp.cleanup();
  }
}, 120_000);
