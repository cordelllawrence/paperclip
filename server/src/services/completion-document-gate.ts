import { createHash } from "node:crypto";
import { desc, and, eq, isNull, ne, sql } from "drizzle-orm";
import { ISSUE_CONTINUATION_SUMMARY_DOCUMENT_KEY } from "@paperclipai/shared";
import type { Db } from "@paperclipai/db";
import { heartbeatRunEvents, heartbeatRuns, documents, documentRevisions, issueDocuments, issueThreadInteractions, issues } from "@paperclipai/db";

export type CompletionGateFailureCode =
  | "completion_missing_document"
  | "completion_document_by_other_agent"
  | "completion_missing_manager_consultation";

export interface CompletionGateResult {
  ok: boolean;
  code?: CompletionGateFailureCode;
  message?: string;
  details?: Record<string, unknown>;
}

// A brief may name both the inputs to read and the outputs to save. Keep
// ambiguous keys enforceable. A later write verb starts a fresh requirement.
function outputInstructions(text: string): string {
  return text.split(/(?<=[.!?\n;])/).map(sentence => {
    // Keep verbs used as keys (for example "document keyed review") intact.
    const read = /(?:^|[\s,])(?:read|consult|refer to|paperclip_read_document)\s+(?!(?:and|or)\s)/i.exec(sentence);
    if (!read || /\b(?:keyed|key)\s+$/i.test(sentence.slice(0, read.index + 1))) return sentence;
    const tail = sentence.slice(read.index + read[0].length);
    const write = tail.search(/\b(?:save|saving|write|writing|deliver|delivering|create|creating|publish|publishing|update|updating|edit|editing|produce|producing|submit|submitting|draft|drafting|paperclip_write_document)\b/i);
    return sentence.slice(0, read.index) + (write < 0 ? "" : " " + tail.slice(write));
  }).join("");
}

// Check the actual saved revision. Comments can be stale or absent.
export async function assertCompletionArtifact(input: {
  db: Db;
  runId?: string | null;
  objective?: string;
  issue: {
    id: string;
    companyId: string;
    description: string | null;
    assigneeAgentId: string | null;
    parentId: string | null;
  };
  // operator-override. When a status transition comes from a human
  // user with no agent/run context (actorUserId set, actorAgentId null), the
  // operator has reviewed the deliverable and is accepting completion. The
  // gate was built to stop AGENT false-closes; an operator closing a stuck
  // recovery is the audit trail, not something the gate should re-check.
  actorAgentId?: string | null;
  actorUserId?: string | null;
}): Promise<CompletionGateResult> {
  if (input.actorUserId && !input.actorAgentId) return { ok: true };
  if (!input.issue.assigneeAgentId) return { ok: true };

  const parentDescriptionPromise = input.issue.parentId
    ? input.db
        .select({ description: issues.description })
        .from(issues)
        .where(eq(issues.id, input.issue.parentId))
        .limit(1)
        .then((rows) => rows[0]?.description ?? null)
    : Promise.resolve(null);

  const [linkedDocs, parentDescription] = await Promise.all([
    input.db
      .select({
        taskId: issueDocuments.issueId, key: issueDocuments.key, revision: documents.latestRevisionId,
        author: documentRevisions.createdByAgentId,
        writerRun: documentRevisions.createdByRunId,
        hasBody: sql<boolean>`${documents.latestBody} ~ '[^[:space:]]'`,
      })
      .from(issueDocuments)
      .innerJoin(documents, eq(documents.id, issueDocuments.documentId))
      .leftJoin(documentRevisions, and(
        eq(documentRevisions.id, documents.latestRevisionId),
        eq(documentRevisions.documentId, documents.id),
        eq(documentRevisions.companyId, input.issue.companyId),
      ))
      .where(and(
        eq(issueDocuments.issueId, input.issue.id),
        eq(documents.companyId, input.issue.companyId),
        ne(issueDocuments.key, ISSUE_CONTINUATION_SUMMARY_DOCUMENT_KEY),
      )),
    parentDescriptionPromise,
  ]);

  // Delegation briefs can quote other agents' keys. Scope explicit requirements
  // to the local deliverable, never inherit a parent's key.
  const description = input.issue.description ?? "";
  const local = description.split(/\bYOUR (?:DELIVERABLE|SCOPE|TASK|ASSIGNMENT)\s*:/i);
  const scope = local.length > 1 ? local.at(-1)! : input.issue.parentId
    ? description.split(/\n\s*\n/).filter(section => !/^\s*CEO:/im.test(section)).join("\n")
    : description.split(/^\s*CEO:/im).at(-1)!;
  // Only treat a follow-up as an additional key requirement when it
  // explicitly asks for delivery. A read/reference alone is not a write.
  const objective = input.objective ?? "";
  const extra = (!description || !objective.includes(description)) && /\b(?:save|copy|write|publish|deliver)\b/i.test(objective)
    ? objective.split(/\bYOUR (?:DELIVERABLE|SCOPE|TASK|ASSIGNMENT)\s*:/i).at(-1)! : "";
  const outputs = outputInstructions(scope + "\n" + extra);
  const keys = [...new Set(Array.from(outputs.matchAll(
    /\b(?:keyed|with key|document key is|(?:into|under|as|to) (?:the )?(?:originally required )?document key)\s*[:=]?\s+[`"']?([a-z0-9_-]+)\b/gi,
  ), match => match[1]))];
  // Explicit sibling edit contract. Read evidence only, never grant access.
  // The board may legitimately assign a second task to the original writer.
  const targets = Array.from(scope.matchAll(/\bpaperclip_write_task_document\s+on\s+task\s+([a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}),?\s+key\s+[`"']?([a-z0-9_-]+)\b/gi));
  for (const [, target, key] of targets) {
    if (target.toLowerCase() === input.issue.id) continue;
    const [proof]: Array<{ taskId: string; revision: string | null; key: string; author: string | null; writerRun: string | null; hasBody: boolean }> = input.issue.parentId && input.runId && key !== ISSUE_CONTINUATION_SUMMARY_DOCUMENT_KEY
      ? await input.db.select({
          writerRun: documentRevisions.createdByRunId,
          author: documentRevisions.createdByAgentId,
          taskId: issueDocuments.issueId, key: issueDocuments.key, revision: documents.latestRevisionId,
          hasBody: sql<boolean>`${documents.latestBody} ~ '[^[:space:]]'`,
        }).from(issues)
          .innerJoin(issueDocuments, eq(issueDocuments.issueId, issues.id))
          .innerJoin(documents, eq(documents.id, issueDocuments.documentId))
          .innerJoin(documentRevisions, eq(documentRevisions.id, documents.latestRevisionId))
          .innerJoin(heartbeatRuns, eq(heartbeatRuns.id, documentRevisions.createdByRunId))
          .where(and(
            eq(issues.companyId,input.issue.companyId), eq(issues.parentId,input.issue.parentId),
            eq(issues.id,target), eq(issues.assigneeAgentId,input.issue.assigneeAgentId),
            eq(issueDocuments.key,key), eq(documents.companyId,input.issue.companyId),
            eq(documentRevisions.companyId,input.issue.companyId), eq(documentRevisions.documentId,documents.id),
            sql`coalesce(${heartbeatRuns.issueId}, ${heartbeatRuns.nativeIssueId}) = ${input.issue.id}`, eq(heartbeatRuns.companyId,input.issue.companyId),
            eq(heartbeatRuns.agentId,input.issue.assigneeAgentId),
            sql`${documentRevisions.revisionNumber} > 1`,
          )).limit(1) : [];
    if (!proof?.hasBody || proof.author !== input.issue.assigneeAgentId || proof.writerRun !== input.runId) {
      return {ok:false,code:"completion_missing_document",
        message:"Verify the requested sibling edit. Use paperclip_write_task_document on task " + target +
          " with key " + key + " and its current baseRevisionId. If the edit cannot be saved, report a blocker."};
    }
    linkedDocs.push(proof);
  }
  // A previous revision cannot establish that a rejected edit succeeded.
  // Legacy events have no target and retain their previous last-write behavior.
  if (input.runId) {
    const target = sql<string>`${heartbeatRunEvents.payload} #>> '{prpEvent,payload,target}'`;
    const writes = await input.db.selectDistinctOn([target], {
      target,
      output: sql<string>`${heartbeatRunEvents.payload} #>> '{prpEvent,payload,output}'`,
      status: sql<string>`${heartbeatRunEvents.payload} #>> '{prpEvent,payload,status}'`,
    }).from(heartbeatRunEvents).innerJoin(heartbeatRuns, eq(heartbeatRuns.id, heartbeatRunEvents.runId))
      .where(and(
        eq(heartbeatRunEvents.runId, input.runId),
        eq(heartbeatRunEvents.companyId, input.issue.companyId),
        eq(heartbeatRuns.companyId, input.issue.companyId),
        eq(heartbeatRuns.agentId, input.issue.assigneeAgentId),
        sql`coalesce(${heartbeatRuns.issueId}, ${heartbeatRuns.nativeIssueId}) = ${input.issue.id}`,
        eq(heartbeatRunEvents.eventType, "tool.execution.completed"),
        sql`${heartbeatRunEvents.payload} #>> '{prpEvent,payload,name}' in ('paperclip_write_document','paperclip_write_task_document','write_document','write_task_document')`,
      )).orderBy(target, desc(heartbeatRunEvents.seq));
    // Match opaque OpenCode targets even when the provider truncated the receipt.
    // The implicit write_document target is always this issue.
    const proofs = new Map<string, typeof linkedDocs[number]>();
    for (const doc of linkedDocs) {
      const ids = doc.taskId === input.issue.id ? [null, doc.taskId] : [doc.taskId];
      for (const id of ids) {
        const identity = JSON.stringify([id, doc.key]);
        proofs.set("document:" + createHash("sha256").update(identity).digest("hex"), doc);
      }
    }
    for (const write of writes) {
      let rejected = write.status !== "completed";
      let revision: unknown;
      let key: unknown;
      try {
        const outer = JSON.parse(write.output);
        const receipt = typeof outer?.text === "string" ? JSON.parse(outer.text) : outer;
        rejected ||= receipt?.success === false || receipt?.ok === false || !!receipt?.error ||
          receipt?.disposition === "rejected";
        const doc = receipt?.document ?? receipt?.data;
        revision = doc?.latestRevisionId;
        key = doc?.key;
      } catch { /* Legacy truncated output still requires persisted proof. */ }
      const saved = linkedDocs.some(d =>
        (!write.target?.startsWith("document:") || proofs.get(write.target) === d) &&
        d.writerRun === input.runId && d.hasBody &&
        d.author === input.issue.assigneeAgentId && (!revision || d.revision === revision) && (!key || d.key === key));
      if (rejected || !saved) {
        return { ok: false, code: "completion_missing_document",
          message: "A document write failed or its current revision could not be verified. Read the latest document, use its latestRevisionId as baseRevisionId for edits, then save and verify. If unable to save, report the blocker." };
      }
    }
  }
  const requiresDoc = /write_(?:task_)?document|readable Paperclip task document|save .* as a .* document|task document keyed/i;
  if (!keys.length && !linkedDocs.length && !requiresDoc.test(outputInstructions(description)) && !requiresDoc.test(outputInstructions(parentDescription ?? ""))) {
    return { ok: true };
  }
  const valid = linkedDocs.filter(d => d.hasBody && d.author === input.issue.assigneeAgentId);
  if (!keys.length && valid.length) return { ok: true };
  for (const key of keys.length ? keys : [null]) {
    if (valid.some(d => d.key === key)) continue;
    const doc = linkedDocs.find(d => (!key || d.key === key) && d.hasBody && d.author);
    return {
      ok: false,
      code: doc ? "completion_document_by_other_agent" : "completion_missing_document",
      message: "The assignee must save a nonempty task document" + (key ? " keyed " + key : "") +
        " on this issue before closing. A workspace file does not count. " +
        "Use the active task’s write_document operation with key, title, body, baseRevisionId and idempotencyKey. " +
        "Use null for a new baseRevisionId or the latest revision ID for edits. Verify the saved revision and author. " +
        "If you cannot save it, report the blocker instead of retrying completion.",
      details: { key },
    };
  }
  return { ok: true };
}

/**
 * When a task's brief explicitly contains a `Decision needed:` line,
 * the agent must open at least one `questions`-kind interaction on the
 * issue before closing. Check at completion because an instruction alone cannot enforce consultation.
 */
export async function assertManagerConsultationIfDecisionShaped(input: {
  db: Db;
  issue: { id: string; companyId: string; description: string | null };
}): Promise<CompletionGateResult> {
  const { db, issue } = input;
  if (!issue.description || !/(?:^|\n)\s*\*{0,3}\s*Decision needed:/i.test(issue.description)) {
    return { ok: true };
  }
  const interactions = await db
    .select({ id: issueThreadInteractions.id, status: issueThreadInteractions.status })
    .from(issueThreadInteractions)
    .where(
      and(
        eq(issueThreadInteractions.companyId, issue.companyId),
        eq(issueThreadInteractions.issueId, issue.id),
        eq(issueThreadInteractions.kind, "ask_user_questions"),
        ne(issueThreadInteractions.status, "cancelled"),
      ),
    )
    .limit(1);
  if (interactions.length === 0) {
    return {
      ok: false,
      code: "completion_missing_manager_consultation",
      message:
        "This task's brief contains a Decision needed: line; completion requires at least one questions-kind interaction to have been opened on the issue (for example via request_human_input). Open the consultation first, resolve it, then mark done.",
      details: { issueId: issue.id },
    };
  }
  return { ok: true };
}
