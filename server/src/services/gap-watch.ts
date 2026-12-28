import { readdir } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { materializeIsolatedTaskDirectory } from "./isolated-task-directory.js";
import { join } from "node:path";
import { and, desc, eq, gte, inArray, isNotNull, isNull, ne, notInArray, sql } from "drizzle-orm";
import type { Logger } from "pino";
import type { Db } from "@paperclipai/db";
import { executionWorkspaces, heartbeatRunEvents, heartbeatRuns, issueComments, issues, issueThreadInteractions, issueWorkProducts } from "@paperclipai/db";

/**
 * Opt-in diagnostics for incomplete runs and unresolved questions.
 * Observe logs counts. Annotate also posts per-run or per-question comments.
 * Registering isolated workspace files requires a second explicit opt-in.
 */
function watchMode() {
  if (process.env.PAPERCLIP_GAP_WATCH_DISABLED === "1") return "off";
  const mode = process.env.PAPERCLIP_GAP_WATCH_MODE;
  return mode === "observe" || mode === "annotate" ? mode : "off";
}

const GAP_WATCH_SOURCE = "gap-watch";
const GAP_WATCH_VERSION = "v1";
const GAP_WATCH_BODY_PREFIX = "**gap-watch**";
const WORKSPACE_HARVEST_PROVIDER = "workspace-harvest";
const WORKSPACE_HARVEST_TYPE = "workspace_file";
const WORKSPACE_HARVEST_REVIEW_STATE = "pending_auto_harvest";

function harvestEnabled(): boolean {
  return process.env.PAPERCLIP_WORKSPACE_HARVEST_ENABLED === "1"
    && process.env.PAPERCLIP_WORKSPACE_HARVEST_DISABLED !== "1";
}

function countDecisionMarkers(description: string | null | undefined): number {
  if (!description) return 0;
  const re = /(?:^|\n)\s*\*{0,3}\s*Decision needed:/gi;
  const m = description.match(re);
  return m ? m.length : 0;
}

type RunRow = {
  id: string;
  companyId: string;
  issueId: string | null;
  agentId: string;
};

async function agentMessageCount(db: Db, runId: string): Promise<number> {
  // item.completed events carry an item.kind nested in the payload.
  // Count how many had kind="agentMessage".
  const rows = await db
    .select({ id: heartbeatRunEvents.id })
    .from(heartbeatRunEvents)
    .where(
      and(
        eq(heartbeatRunEvents.runId, runId),
        eq(heartbeatRunEvents.eventType, "item.completed"),
        sql`${heartbeatRunEvents.payload}#>>'{prpEvent,payload,item,kind}' = 'agentMessage'`,
      ),
    );
  return rows.length;
}

async function toolExecCount(db: Db, runId: string): Promise<number> {
  const rows = await db
    .select({ id: heartbeatRunEvents.id })
    .from(heartbeatRunEvents)
    .where(and(eq(heartbeatRunEvents.runId, runId), eq(heartbeatRunEvents.eventType, "tool.execution.started")));
  return rows.length;
}

async function closedViaProposalWithoutFinish(db: Db, runId: string): Promise<boolean> {
  // A blocker is a separate outcome. Only a proposed completion needs finish.
  const [proposed] = await db
    .select({ disposition: sql<string>`${heartbeatRunEvents.payload}#>>'{prpEvent,payload,reportedWorkDisposition}'` })
    .from(heartbeatRunEvents)
    .where(and(eq(heartbeatRunEvents.runId, runId), eq(heartbeatRunEvents.eventType, "run.result.proposed")))
    .orderBy(desc(heartbeatRunEvents.seq))
    .limit(1);
  if (proposed?.disposition !== "done") return false;
  // Was there a `paperclip_finish` tool.execution.completed?
  // The tool name sits inside the nested payload. Extract via JSON path.
  const [finish] = await db
    .select({ id: heartbeatRunEvents.id })
    .from(heartbeatRunEvents)
    .where(
      and(
        eq(heartbeatRunEvents.runId, runId),
        eq(heartbeatRunEvents.eventType, "tool.execution.completed"),
        sql`${heartbeatRunEvents.payload}#>>'{prpEvent,payload,name}' = 'paperclip_finish'`,
      ),
    )
    .limit(1);
  return !finish;
}

async function workspaceFileSummary(
  issue: { companyId: string; id: string; workspaceId: string | null; cwd: string | null },
  logger: Logger,
) {
  if (!issue.workspaceId || !issue.cwd) return null;
  try {
    // Reuse validates ownership segments and rejects symlink directories.
    // It never creates an absent workspace or guesses a previous retry path.
    const dir = await materializeIsolatedTaskDirectory({
      companyId: issue.companyId, issueId: issue.id, reuseCwd: issue.cwd,
    });
    const entries = await readdir(dir, { withFileTypes: true });
    const names = entries.filter(entry => entry.isFile() && !entry.name.startsWith("."))
      .map(entry => entry.name).sort();
    return { dir, workspaceId: issue.workspaceId, names };
  } catch (error) {
    logger.warn({ issueId: issue.id, workspaceId: issue.workspaceId, code: (error as NodeJS.ErrnoException).code },
      "gap-watch: workspace unavailable or outside isolated scope");
    return null;
  }
}

async function workProductCount(db: Db, issueId: string): Promise<number> {
  const rows = await db
    .select({ id: issueWorkProducts.id })
    .from(issueWorkProducts)
    .where(eq(issueWorkProducts.issueId, issueId));
  return rows.length;
}

async function alreadyHarvested(db: Db, issueId: string): Promise<boolean> {
  const [existing] = await db
    .select({ id: issueWorkProducts.id })
    .from(issueWorkProducts)
    .where(and(eq(issueWorkProducts.issueId, issueId), eq(issueWorkProducts.provider, WORKSPACE_HARVEST_PROVIDER)))
    .limit(1);
  return !!existing;
}

async function harvestWorkspaceFiles(input: {
  db: Db;
  logger: Logger;
  companyId: string;
  projectId: string | null;
  issueId: string;
  runId: string;
  files: string[];
  dir: string;
  workspaceId: string;
}): Promise<number> {
  if (!input.files.length) return 0;
  if (await alreadyHarvested(input.db, input.issueId)) return 0;

  const now = new Date();
  const rows = input.files.map(filename => ({
    companyId: input.companyId,
    projectId: input.projectId,
    issueId: input.issueId,
    type: WORKSPACE_HARVEST_TYPE,
    provider: WORKSPACE_HARVEST_PROVIDER,
    externalId: filename,
    title: filename,
    executionWorkspaceId: input.workspaceId,
    url: pathToFileURL(join(input.dir, filename)).href,
    status: "pending_review",
    reviewState: WORKSPACE_HARVEST_REVIEW_STATE,
    isPrimary: false,
    healthStatus: "unknown",
    summary: null,
    metadata: { source: "gap-watch", version: GAP_WATCH_VERSION, harvestedAt: now.toISOString() },
    createdByRunId: input.runId,
  }));

  await input.db.insert(issueWorkProducts).values(rows);
  input.logger.warn(
    { issueId: input.issueId, companyId: input.companyId, runId: input.runId, count: rows.length, provider: WORKSPACE_HARVEST_PROVIDER },
    "gap-watch: harvested workspace files to issueWorkProducts",
  );
  return rows.length;
}

async function nonCancelledQuestionCount(db: Db, issueId: string): Promise<number> {
  const rows = await db
    .select({ id: issueThreadInteractions.id })
    .from(issueThreadInteractions)
    .where(
      and(
        eq(issueThreadInteractions.issueId, issueId),
        eq(issueThreadInteractions.kind, "ask_user_questions"),
        sql`${issueThreadInteractions.status} <> 'cancelled'`,
      ),
    );
  return rows.length;
}

async function alreadyAnnotated(db: Db, issueId: string, id: string, kind: "runId" | "interactionId" = "runId") {
  // Use full identifiers when available. Older notices only quoted a short id.
  const [existing] = await db
    .select({ id: issueComments.id })
    .from(issueComments)
    .where(and(
      eq(issueComments.issueId, issueId),
      eq(issueComments.authorType, "system"),
      sql`${issueComments.body} like ${GAP_WATCH_BODY_PREFIX + "%"}`,
      sql`(
        ${issueComments.metadata}->>${kind}::text = ${id}
        or (${issueComments.metadata}->>'runId' is null
          and ${issueComments.metadata}->>'interactionId' is null
          and ${issueComments.body} like ${"%" + id.slice(0, 8) + "%"})
      )`,
    ))
    .limit(1);
  return !!existing;
}

function buildGapNotice(input: {
  runId: string;
  patternA: boolean;
  patternB: boolean;
  patternC: boolean;
  decisionMarkers: number;
  workspaceCount: number;
}): string {
  const lines: string[] = [];
  lines.push("**gap-watch** · Review the reported completion");
  lines.push("");
  if (input.patternA) {
    lines.push(`- **Missing finish confirmation.** Run \`${input.runId.slice(0, 8)}\` reported the work as done, but Paperclip recorded no completed \`paperclip_finish\` call. Check the saved work before accepting it.`);
  }
  if (input.patternB) {
    lines.push(`- **Unregistered workspace files.** Paperclip found ${input.workspaceCount} workspace ${input.workspaceCount === 1 ? "file" : "files"} before any work products were registered. Check which files belong to this task.`);
  }
  if (input.patternC) {
    lines.push(`- **Decision requested without a recorded question.** The brief flags ${input.decisionMarkers} ${input.decisionMarkers === 1 ? "decision" : "decisions"}, but Paperclip found no question that was still open or answered. Check whether a decision is still needed.`);
  }
  return lines.join("\n");
}

export async function runGapWatchTick(db: Db, logger: Logger): Promise<void> {
  const mode = watchMode();
  if (mode === "off") return;
  const annotate = mode === "annotate";
  const lookbackMinutes = Number(process.env.PAPERCLIP_GAP_WATCH_LOOKBACK_MIN ?? "90");
  const since = new Date(Date.now() - lookbackMinutes * 60 * 1000);

  // A cancelled run can signal an interruption on an open task. Closing
  // the task itself ends monitoring. Filter before the bounded scans.
  const openTask = notInArray(issues.status, ["done", "cancelled"]);
  const sameTask = and(eq(issues.id, heartbeatRuns.issueId), eq(issues.companyId, heartbeatRuns.companyId));
  const collectFinishedFiles = annotate && harvestEnabled();
  const runs = await db
    .select({
      id: heartbeatRuns.id,
      companyId: heartbeatRuns.companyId,
      issueId: heartbeatRuns.issueId,
      agentId: heartbeatRuns.agentId,
      workspaceId: sql<string | null>`${heartbeatRuns.contextSnapshot}->>'executionWorkspaceId'`,
    })
    .from(heartbeatRuns)
    .innerJoin(issues, sameTask)
    .where(
      and(
        collectFinishedFiles ? ne(issues.status, "cancelled") : openTask,
        gte(heartbeatRuns.finishedAt, since),
        isNotNull(heartbeatRuns.finishedAt),
        isNotNull(heartbeatRuns.issueId),
        eq(heartbeatRuns.status, "succeeded"),
      ),
    )
    .orderBy(desc(heartbeatRuns.finishedAt))
    .limit(500);

  let scanned = 0;
  let patternA = 0;
  let patternB = 0;
  let patternC = 0;
  let annotated = 0;
  let skippedAlreadyAnnotated = 0;
  let harvestTotal = 0;

  for (const run of runs) {
    scanned++;
    if (!run.issueId) continue;
    const proposedWithoutFinish = await closedViaProposalWithoutFinish(db, run.id);
    if (!proposedWithoutFinish) continue;
    patternA++;

    const [issue] = await db
      .select({ id: issues.id, companyId: issues.companyId, projectId: issues.projectId, status: issues.status, description: issues.description,
        workspaceId: executionWorkspaces.id, cwd: executionWorkspaces.cwd })
      .from(issues)
      .leftJoin(executionWorkspaces, and(
        eq(executionWorkspaces.id, issues.executionWorkspaceId),
        eq(executionWorkspaces.companyId, issues.companyId),
        eq(executionWorkspaces.sourceIssueId, issues.id),
        eq(executionWorkspaces.status, "active"),
        // Older tasks use shared_workspace for task-specific directories.
        // The path must still pass isolated directory validation below.
        inArray(executionWorkspaces.mode, ["isolated_workspace", "shared_workspace"]),
        isNull(executionWorkspaces.projectWorkspaceId),
        eq(executionWorkspaces.strategyType, "project_primary"),
        eq(executionWorkspaces.providerType, "local_fs"),
        isNull(executionWorkspaces.repoUrl),
        isNull(executionWorkspaces.branchName),
      ))
      .where(and(eq(issues.id, run.issueId), eq(issues.companyId, run.companyId)))
      .limit(1);
    if (!issue || issue.status === "cancelled") continue;

    const decisionMarkers = countDecisionMarkers(issue.description);
    const askCount = decisionMarkers > 0 ? await nonCancelledQuestionCount(db, issue.id) : 0;
    const patternCActive = decisionMarkers > 0 && askCount === 0;
    if (patternCActive) patternC++;

    const workspace = run.workspaceId && run.workspaceId === issue.workspaceId
      ? await workspaceFileSummary(issue, logger) : null;
    const workspaceCount = workspace?.names.length ?? 0;
    const wpCount = workspaceCount > 0 ? await workProductCount(db, issue.id) : 0;
    const patternBActive = workspaceCount > 0 && wpCount === 0;
    if (patternBActive) patternB++;
    if (!annotate) continue;

    // Harvest is independent of annotation dedup: alreadyHarvested is
    // checked separately so a previously-annotated Pattern B issue
    // can still register pending files after an operator enables harvesting.
    if (workspace && patternBActive && harvestEnabled()) {
      try {
        const harvested = await harvestWorkspaceFiles({
          db, logger,
          companyId: issue.companyId,
          projectId: issue.projectId ?? null,
          issueId: issue.id,
          runId: run.id,
          files: workspace.names,
          dir: workspace.dir,
          workspaceId: workspace.workspaceId,
        });
        if (harvested > 0) harvestTotal += harvested;
      } catch (err) {
        logger.warn({ err, issueId: issue.id }, "gap-watch: workspace harvest failed");
      }
    }

    if (issue.status === "done") continue;
    const activePatterns: string[] = ["A"];
    if (patternBActive) activePatterns.push("B");
    if (patternCActive) activePatterns.push("C");

    if (await alreadyAnnotated(db, issue.id, run.id)) {
      skippedAlreadyAnnotated++;
      continue;
    }

    const body = buildGapNotice({
      runId: run.id,
      patternA: true,
      patternB: patternBActive,
      patternC: patternCActive,
      decisionMarkers,
      workspaceCount,
    });
    await db.insert(issueComments).values({
      companyId: issue.companyId,
      issueId: issue.id,
      authorType: "system",
      body,
      metadata: { source: GAP_WATCH_SOURCE, version: 1, sections: [], runId: run.id, patterns: activePatterns },
    });
    annotated++;
    logger.warn(
      {
        runId: run.id,
        issueId: issue.id,
        companyId: issue.companyId,
        patterns: activePatterns,
        decisionMarkers,
        askCount,
        workspaceFileCount: workspaceCount,
        workProductCount: wpCount,
      },
      "gap-watch: agent reported completion without a recorded finish",
    );
  }

  // Second pass — Pattern D: cancelled runs with no agentMessage.
  // Separate from the A/B/C loop because that one gates on
  // `proposedWithoutFinish` which is only meaningful for runs that
  // actually proposed a result. Cancelled runs never propose, so
  // they need their own scan.
  const cancelledMinDurationMs = Number(process.env.PAPERCLIP_GAP_WATCH_PATTERN_D_MIN_MS ?? String(2 * 60 * 1000));
  const cancelledRuns: Array<RunRow & { startedAt: Date | null; finishedAt: Date | null }> = await db
    .select({
      id: heartbeatRuns.id,
      companyId: heartbeatRuns.companyId,
      issueId: heartbeatRuns.issueId,
      agentId: heartbeatRuns.agentId,
      startedAt: heartbeatRuns.startedAt,
      finishedAt: heartbeatRuns.finishedAt,
    })
    .from(heartbeatRuns)
    .innerJoin(issues, sameTask)
    .where(
      and(
        openTask,
        gte(heartbeatRuns.finishedAt, since),
        isNotNull(heartbeatRuns.finishedAt),
        isNotNull(heartbeatRuns.issueId),
        eq(heartbeatRuns.status, "cancelled"),
      ),
    )
    .orderBy(desc(heartbeatRuns.finishedAt))
    .limit(500);

  let scannedD = 0;
  let patternD = 0;
  let annotatedD = 0;
  let skippedAlreadyAnnotatedD = 0;

  for (const cancelled of cancelledRuns) {
    scannedD++;
    if (!cancelled.issueId) continue;
    const durationMs = cancelled.startedAt && cancelled.finishedAt
      ? cancelled.finishedAt.getTime() - cancelled.startedAt.getTime()
      : 0;
    if (durationMs < cancelledMinDurationMs) continue;
    const msgs = await agentMessageCount(db, cancelled.id);
    if (msgs > 0) continue;
    patternD++;
    if (!annotate) continue;

    const [issue] = await db
      .select({ id: issues.id, companyId: issues.companyId })
      .from(issues)
      .where(and(eq(issues.id, cancelled.issueId), eq(issues.companyId, cancelled.companyId), openTask))
      .limit(1);
    if (!issue) continue;

    if (await alreadyAnnotated(db, issue.id, cancelled.id)) {
      skippedAlreadyAnnotatedD++;
      continue;
    }

    const tools = await toolExecCount(db, cancelled.id);
    const durationSec = Math.round(durationMs / 1000);

    const body = [
      "**gap-watch** · **Run cancelled before an agent reply**",
      "",
      `Run \`${cancelled.id.slice(0, 8)}\` was cancelled after ${durationSec}s. The agent started ${tools} tool ${tools === 1 ? "call" : "calls"} but left no recorded reply.`,
      "",
      "Check the cancellation reason and saved work before deciding whether to retry.",
    ].join("\n");

    await db.insert(issueComments).values({
      companyId: issue.companyId,
      issueId: issue.id,
      authorType: "system",
      body,
      metadata: { source: GAP_WATCH_SOURCE, version: 1, sections: [], runId: cancelled.id, patterns: ["D"] },
    });
    annotatedD++;
    logger.warn(
      {
        runId: cancelled.id,
        issueId: issue.id,
        companyId: issue.companyId,
        patterns: ["D"],
        durationSec,
        toolCalls: tools,
      },
      "gap-watch: run cancelled before an agent reply",
    );
  }

  // Pattern E applies only to the latest failed run for a still-open task.
  const failedRuns: Array<RunRow & { startedAt: Date | null; finishedAt: Date | null; failureCause: string | null }> = await db
    .select({
      id: heartbeatRuns.id,
      companyId: heartbeatRuns.companyId,
      issueId: heartbeatRuns.issueId,
      agentId: heartbeatRuns.agentId,
      failureCause: sql<string | null>`${heartbeatRuns.resultJson}->>'failureCause'`,
      startedAt: heartbeatRuns.startedAt,
      finishedAt: heartbeatRuns.finishedAt,
    })
    .from(heartbeatRuns)
    .innerJoin(issues, sameTask)
    .where(
      and(
        openTask,
        gte(heartbeatRuns.finishedAt, since),
        isNotNull(heartbeatRuns.finishedAt),
        isNotNull(heartbeatRuns.issueId),
        eq(heartbeatRuns.status, "failed"),
      ),
    )
    .orderBy(desc(heartbeatRuns.finishedAt))
    .limit(500);

  let scannedE = 0;
  let patternE = 0;
  let annotatedE = 0;
  let skippedAlreadyAnnotatedE = 0;
  let skippedNotCurrentE = 0;

  // Build a per-issue "latest run finishedAt" map so we only annotate on
  // the MOST RECENT run per issue. An older failed run on an issue that
  // later has a successful run is already-resolved.
  const latestRunPerIssue = new Map<string, { runId: string; finishedAt: Date; status: string }>();
  for (const row of await db
    .select({
      id: heartbeatRuns.id,
      issueId: heartbeatRuns.issueId,
      finishedAt: heartbeatRuns.finishedAt,
      status: heartbeatRuns.status,
    })
    .from(heartbeatRuns)
    .innerJoin(issues, sameTask)
    .where(
      and(
        openTask,
        gte(heartbeatRuns.finishedAt, since),
        isNotNull(heartbeatRuns.finishedAt),
        isNotNull(heartbeatRuns.issueId),
      ),
    )
    .orderBy(desc(heartbeatRuns.finishedAt))
    .limit(2000)) {
    if (!row.issueId || !row.finishedAt) continue;
    const prior = latestRunPerIssue.get(row.issueId);
    if (!prior || row.finishedAt > prior.finishedAt) {
      latestRunPerIssue.set(row.issueId, { runId: row.id, finishedAt: row.finishedAt, status: row.status });
    }
  }

  for (const failed of failedRuns) {
    scannedE++;
    if (!failed.issueId) continue;

    // Only annotate on the LATEST run per issue. If a later run (any
    // status) exists, the failure is no longer the current state.
    const latest = latestRunPerIssue.get(failed.issueId);
    if (!latest || latest.runId !== failed.id) {
      skippedNotCurrentE++;
      continue;
    }

    const [issue] = await db
      .select({
        id: issues.id,
        companyId: issues.companyId,
        status: issues.status,
        title: issues.title,
      })
      .from(issues)
      .where(and(eq(issues.id, failed.issueId), eq(issues.companyId, failed.companyId)))
      .limit(1);
    if (!issue) continue;
    if (issue.status !== "in_progress" && issue.status !== "blocked") continue;
    patternE++;
    if (!annotate) continue;

    if (await alreadyAnnotated(db, issue.id, failed.id)) {
      skippedAlreadyAnnotatedE++;
      continue;
    }

    const durationSec = failed.startedAt && failed.finishedAt
      ? Math.round((failed.finishedAt.getTime() - failed.startedAt.getTime()) / 1000)
      : null;

    const body = [
      failed.failureCause === "native_turn_timeout"
        ? "**gap-watch** · **Agent reached its time limit**"
        : failed.failureCause === "completion_document_rejected"
          ? "**gap-watch** · **Required document could not be verified**"
          : "**gap-watch** · **Run failed with no later result**",
      "",
      `Run \`${failed.id.slice(0, 8)}\` failed${durationSec === null ? "" : ` after ${durationSec}s`}. At the time of this check, the task was ${issue.status === "blocked" ? "blocked" : "still in progress"}. No later run had finished.`,
      "",
      "Check whether a retry is queued or running. If none is active, review the error and any saved work before retrying.",
    ].join("\n");

    await db.insert(issueComments).values({
      companyId: issue.companyId,
      issueId: issue.id,
      authorType: "system",
      body,
      metadata: { source: GAP_WATCH_SOURCE, version: 1, sections: [], runId: failed.id, patterns: ["E"] },
    });
    annotatedE++;
    logger.warn(
      {
        runId: failed.id,
        issueId: issue.id,
        companyId: issue.companyId,
        patterns: ["E"],
        issueStatus: issue.status,
        durationSec,
      },
      "gap-watch: failed run with no later result on an open task",
    );
  }

  // Pending questions are waiting for input, independent of completion gaps.
  const staleQuestionMinutes = Number(process.env.PAPERCLIP_GAP_WATCH_PATTERN_F_MIN_MIN ?? "30");
  const nowMs = Date.now();
  const staleCutoff = new Date(nowMs - staleQuestionMinutes * 60 * 1000);

  const pendingQuestions = await db
    .select({
      id: issueThreadInteractions.id,
      companyId: issueThreadInteractions.companyId,
      issueId: issueThreadInteractions.issueId,
      createdAt: issueThreadInteractions.createdAt,
      title: issueThreadInteractions.title,
      effectiveResolverPolicy: issueThreadInteractions.effectiveResolverPolicy,
    })
    .from(issueThreadInteractions)
    .innerJoin(issues, and(eq(issues.id, issueThreadInteractions.issueId), eq(issues.companyId, issueThreadInteractions.companyId)))
    .where(
      and(
        eq(issueThreadInteractions.kind, "ask_user_questions"),
        openTask,
        eq(issueThreadInteractions.status, "pending"),
      ),
    )
    .orderBy(desc(issueThreadInteractions.createdAt))
    .limit(500);

  let scannedF = 0;
  let patternF = 0;
  let annotatedF = 0;
  let skippedAlreadyAnnotatedF = 0;

  for (const q of pendingQuestions) {
    scannedF++;
    if (!q.createdAt || q.createdAt > staleCutoff) continue;
    patternF++;
    if (!annotate) continue;

    const interactionShort = q.id.slice(0, 8);
    if (await alreadyAnnotated(db, q.issueId, q.id, "interactionId")) {
      skippedAlreadyAnnotatedF++;
      continue;
    }

    const pendingMinutes = Math.round((nowMs - q.createdAt.getTime()) / 60000);
    const resolver = q.effectiveResolverPolicy === "human_only"
      ? "A human must answer."
      : q.effectiveResolverPolicy === "not_creator"
        ? "Someone other than the person or agent who asked must answer."
        : q.effectiveResolverPolicy === "anyone"
          ? "Any authorized participant can answer."
          : "Check who can answer in the task.";
    const body = [
      "**gap-watch** · **Question awaiting an answer**",
      "",
      `Question \`${interactionShort}\` had been pending for ${pendingMinutes} ${pendingMinutes === 1 ? "minute" : "minutes"} at the time of this check. ${resolver}`,
      "",
      "Review the pending question and answer or dismiss it if you have the required authority.",
    ].join("\n");

    await db.insert(issueComments).values({
      companyId: q.companyId,
      issueId: q.issueId,
      authorType: "system",
      body,
      metadata: {
        source: GAP_WATCH_SOURCE,
        version: 1, sections: [],
        interactionId: q.id,
        patterns: ["F"],
      },
    });
    annotatedF++;
    logger.warn(
      {
        interactionId: q.id,
        issueId: q.issueId,
        companyId: q.companyId,
        patterns: ["F"],
        pendingMinutes,
      },
      "gap-watch: question still awaiting an answer",
    );
  }

  logger.info(
    { mode, scanned, patternA, patternB, patternC, annotated, skippedAlreadyAnnotated, harvestTotal,
      scannedD, patternD, annotatedD, skippedAlreadyAnnotatedD,
      scannedE, patternE, annotatedE, skippedAlreadyAnnotatedE, skippedNotCurrentE,
      scannedF, patternF, annotatedF, skippedAlreadyAnnotatedF,
      lookbackMinutes },
    "gap-watch: tick complete",
  );
}

export function startGapWatch(db: Db, logger: Logger): () => void {
  if (watchMode() === "off") {
    logger.info({}, "gap-watch: disabled");
    return () => {};
  }
  const intervalMs = Number(process.env.PAPERCLIP_GAP_WATCH_EVERY_MS);
  const everyMs = Number.isSafeInteger(intervalMs) && intervalMs >= 1000 && intervalMs <= 2_147_483_647
    ? intervalMs : 120_000;
  let busy = false;
  const run = async () => {
    if (busy) return;
    busy = true;
    try {
      await runGapWatchTick(db, logger);
    } catch (err) {
      logger.warn({ err }, "gap-watch: tick failed");
    } finally {
      busy = false;
    }
  };
  const bootTimer = setTimeout(run, 45_000);
  const interval = setInterval(run, everyMs);
  interval.unref?.();
  bootTimer.unref?.();
  logger.info({ everyMs }, "gap-watch: scheduled");
  return () => {
    clearTimeout(bootTimer);
    clearInterval(interval);
  };
}
