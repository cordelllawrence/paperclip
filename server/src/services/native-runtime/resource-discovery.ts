import { and, asc, eq, gt, isNull, ne, sql } from "drizzle-orm";
import { documents, issueDocuments, issues, type Db } from "@paperclipai/db";
import { ISSUE_CONTINUATION_SUMMARY_DOCUMENT_KEY } from "@paperclipai/shared";

import { readableNativeTaskContextIssueIds, type NativeTaskContextAccess } from "./native-task-context-access.js";

function isLowTrustQuarantined(trust: { disposition?: string } | null | undefined) {
  return trust?.disposition === "quarantined";
}

type Search = {query:string; match?:"key"|"contains"; scope?:"task"|"project"; after?:string};
type Task = {id:string; projectId:string|null};

// Resolve an exact reference inside the bound tenant. Never reveal a denied ID.
export async function resolveTaskIdentifier(db: Db, access: NativeTaskContextAccess, identifier: string) {
  try {
    const rows = await db.select({id:issues.id}).from(issues).where(and(
      eq(issues.companyId, access.companyId), eq(issues.identifier, identifier.toUpperCase()),
      isNull(issues.hiddenAt),
    )).limit(2);
    const missing = {status:"NO_VISIBLE_MATCH", guidance:"Check the identifier or ask the owner. This does not establish absence."} as const;
    if (rows.length !== 1) return missing;
    const id = rows[0]!.id;
    const readable = await readableNativeTaskContextIssueIds(db, {...access, requireReadDecision:true}, [id]);
    return readable.has(id) ? {status:"FOUND" as const, taskId:id} : missing;
  } catch {
    return {status:"UNAVAILABLE" as const, guidance:"Lookup failed. Retry later or report the blocker."};
  }
}

export async function findResources(db: Db, access: NativeTaskContextAccess, task: Task, input: Search) {
  const scope = input.scope === "task" || !task.projectId ? "task" : "project";
  const matches = [];
  let cursor = input.after;
  try {
    // Keyset scan. Never issue a cursor or count derived from denied records.
    for (;;) {
      const batch = await db.select({
        documentId: documents.id, key: issueDocuments.key, title: sql<string|null>`left(${documents.title}, 72)`,
        taskId: issues.id, identifier: issues.identifier, latestRevisionId: documents.latestRevisionId,
        revision: documents.latestRevisionNumber, trust: documents.sourceTrust,
      }).from(issues)
        .innerJoin(issueDocuments, eq(issueDocuments.issueId, issues.id))
        .innerJoin(documents, eq(documents.id, issueDocuments.documentId))
        .where(and(
          eq(issues.companyId,access.companyId),eq(issueDocuments.companyId,access.companyId),
          eq(documents.companyId,access.companyId),isNull(issues.hiddenAt),
          scope === "task" ? eq(issues.id,task.id) : eq(issues.projectId,task.projectId!),
          ne(issueDocuments.key,ISSUE_CONTINUATION_SUMMARY_DOCUMENT_KEY),
          cursor ? gt(documents.id,cursor) : undefined,
          input.match === "key" ? eq(issueDocuments.key,input.query) :
            sql`(strpos(lower(${issueDocuments.key}),lower(${input.query})) > 0 or
                 strpos(lower(${documents.title}),lower(${input.query})) > 0)`,
        )).orderBy(asc(documents.id)).limit(32);
      if (!batch.length) break;
      const visible = await readableNativeTaskContextIssueIds(db,{...access,requireReadDecision:true},batch.map(d=>d.taskId));
      for (const {trust,...doc} of batch) {
        if (!visible.has(doc.taskId) || isLowTrustQuarantined(trust)) continue;
        if (matches.length === 3) return {status:"PARTIAL",scope,matches,after:matches[2]!.documentId,
          guidance:"Repeat with after to continue. Results do not imply approval."};
        matches.push({...doc,readTool:doc.taskId === task.id ? "read_document" : "read_task_document"});
      }
      if (batch.length < 32) break;
      cursor = batch[batch.length-1]!.documentId;
    }
    return {status:matches.length>1?"AMBIGUOUS":matches.length?"FOUND":"NO_VISIBLE_MATCH",scope,matches,
      guidance:matches.length?"Unverified metadata. Read by key (plus taskId for other tasks) and verify revision.":"No visible match here. Ask the owner before recreating expected work."};
  } catch {
    return {status:"UNAVAILABLE",scope,guidance:"Lookup failed. Do not infer absence. Retry later or report the blocker."};
  }
}
