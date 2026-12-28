import { and, eq, isNull } from "drizzle-orm";
import {
  agentWakeupRequests, environmentLeases, heartbeatRuns, nativeRunFinalizations, nativeRunResults,
  type Db, type issues,
} from "@paperclipai/db";
import { hasWorkspaceRestoreFailure } from "@paperclipai/shared";
import { notifyExecutionRunWork } from "../execution-control-notifications.js";
import { notifyLiveRunRecovery } from "../live-run-recovery-notifications.js";
import { notifyQueuedRunDispatch } from "../run-dispatch-notifications.js";

// Caller holds the issue, coordinator and run locks. Keep the original failed
// attempt and its evidence. Only the opportunity to resume it has ended.
export async function retireClosedLocalRetry(tx: Db, issue: typeof issues.$inferSelect,
  run: typeof heartbeatRuns.$inferSelect, coordinator: typeof nativeRunFinalizations.$inferSelect, now: Date) {
  const profile = run.runnerProfileJson;
  if (!["done", "cancelled"].includes(issue.status) || issue.executionRunId || issue.checkoutRunId
    || run.status !== "failed" || run.nativePhase !== "retryable_failure" || !run.finishedAt || !run.startedAt
    || !run.wakeupRequestId || run.controllerLeaseExpiresAt || run.contextSnapshot?.nativeQuestionCancellation
    || coordinator.failureCode !== "native_session_interrupted" || coordinator.decisionId
    || coordinator.failureDetail?.recoveryMode !== "exact_checkpoint_resume"
    || coordinator.leaseOwner || coordinator.leaseExpiresAt || coordinator.leaseHolder || coordinator.controlDeadlineAt
    || profile?.nativeWorkspaceSync || profile?.remoteWorkspace || profile?.nativeWorkspaceFinalizationOwner
    || hasWorkspaceRestoreFailure(run.resultJson)) return;

  const leases = await tx.select().from(environmentLeases)
    .where(eq(environmentLeases.heartbeatRunId, run.id)).for("update");
  if (!leases.length || leases.some(lease => lease.companyId !== run.companyId || lease.issueId !== issue.id
    || lease.provider !== "local" || lease.status !== "expired" || lease.leasePolicy !== "ephemeral"
    || lease.cleanupStatus !== "success" || lease.metadata?.pendingCleanupInFlight
    || lease.metadata?.nativeWorkspaceExportResume || lease.metadata?.sandboxStopAndRetain)) return;
  const [result] = await tx.select({ id: nativeRunResults.id }).from(nativeRunResults)
    .where(eq(nativeRunResults.runId, run.id)).limit(1);
  if (result) return;

  const [wake] = await tx.update(agentWakeupRequests).set({
    status: "failed", finishedAt: run.finishedAt, updatedAt: now, error: run.error ?? run.errorCode,
  }).where(and(eq(agentWakeupRequests.id, run.wakeupRequestId), eq(agentWakeupRequests.companyId, run.companyId),
    eq(agentWakeupRequests.agentId, run.agentId), eq(agentWakeupRequests.runId, run.id),
    eq(agentWakeupRequests.status, "claimed"), isNull(agentWakeupRequests.finishedAt)))
    .returning({ id: agentWakeupRequests.id });
  if (!wake) return;

  await notifyExecutionRunWork(tx, { companyId: run.companyId, runId: run.id });
  await notifyLiveRunRecovery(tx, { companyId: run.companyId, runId: run.id, agentId: run.agentId });
  await notifyQueuedRunDispatch(tx, { companyId: run.companyId });
  await tx.update(nativeRunFinalizations).set({
    phase: "terminal_failure", recoveryState: "blocked", nextAttemptAt: null, updatedAt: now,
    failureDetail: { ...coordinator.failureDetail, retryRetirement: { issueStatus: issue.status, at: now.toISOString() } },
  }).where(eq(nativeRunFinalizations.runId, run.id));
  await tx.update(heartbeatRuns).set({ nativePhase: "terminal_failure", nativePhaseUpdatedAt: now, updatedAt: now })
    .where(eq(heartbeatRuns.id, run.id));
}
