import { and, eq, isNull } from "drizzle-orm";
import { type Db, heartbeatRuns, issueThreadInteractions as interactions } from "@paperclipai/db";
import { isUuidLike } from "@paperclipai/shared";
import { projectHumanInteractionResponse } from "./execution-continuation.js";

function object(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" ? value as Record<string, unknown> : {};
}

function single(value: unknown) {
  return Array.isArray(value) && value.length === 1 ? object(value[0]) : {};
}

type Scope = { companyId: string; issueId: string; runId: string; lockSources?: boolean };

export async function selectedConfirmation(db: Db, scope: Scope): Promise<string | null> {
  const run = db.select({ context: heartbeatRuns.contextSnapshot }).from(heartbeatRuns).where(and(
    eq(heartbeatRuns.companyId, scope.companyId), eq(heartbeatRuns.nativeIssueId, scope.issueId),
    eq(heartbeatRuns.id, scope.runId),
  ));
  const [current] = await (scope.lockSources ? run.for("share", { noWait: true }) : run);
  const { interactionId, sourceRunId } = object(object(current?.context?.executionContinuation).trigger);
  if (typeof interactionId !== "string" || !isUuidLike(interactionId) ||
      typeof sourceRunId !== "string" || !isUuidLike(sourceRunId)) return null;
  const query = db.select().from(interactions).where(and(
    eq(interactions.companyId, scope.companyId), eq(interactions.issueId, scope.issueId),
    eq(interactions.id, interactionId), eq(interactions.sourceRunId, sourceRunId),
    eq(interactions.kind, "ask_user_questions"), isNull(interactions.dismissedAt),
  ));
  const [row] = await (scope.lockSources ? query.for("share", { noWait: true }) : query);
  if (!row || projectHumanInteractionResponse(row)?.status !== "answered") return null;
  const question = single(object(object(row.payload).questionSet).questions);
  const answer = single(object(row.result).answers);
  if (question.answerMode !== "single_select" || typeof question.id !== "string" || !question.id ||
      answer.questionId !== question.id || answer.otherText || !Array.isArray(question.options) ||
      !Array.isArray(answer.optionIds) || answer.optionIds.length !== 1) return null;
  const [id] = answer.optionIds;
  if (typeof id !== "string" || !id) return null;
  const { label } = single(question.options.filter(option => object(option).id === id));
  if (typeof label !== "string" || !/^[\p{L}\p{N}][\p{L}\p{M}\p{N} ,.’'()&+/-]{0,119}$/u.test(label)) return null;
  return "Confirmed: " + label.trim();
}

export async function verifiedConfirmation(db: Db, scope: Scope, json: unknown) {
  const saved = object(json);
  const result = object(saved.nativeResult);
  if (saved.finalizationPhase !== "committed" || result.reportedWorkDisposition !== "done") return undefined;
  const expected = await selectedConfirmation(db, scope);
  return expected === result.summary ? expected : null;
}
