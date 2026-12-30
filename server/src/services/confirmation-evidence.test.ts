import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { agents, companies, createDb, heartbeatRuns, issues, issueThreadInteractions } from "@paperclipai/db";
import { startRecoveryPostgres } from "../__tests__/helpers/recovery-postgres.js";
import { resolveHeartbeatRunResponse } from "./heartbeat-run-summary.js";
import { validateNativeDeliverableEvidence as validate } from "./native-runtime/native-deliverable-feedback.js";
import { verifiedConfirmation } from "./confirmation-evidence.js";
import { documentService } from "./documents.js";

let temporary: Awaited<ReturnType<typeof startRecoveryPostgres>>;
beforeAll(async () => { temporary = await startRecoveryPostgres("confirmation-"); });
afterAll(async () => { await temporary?.cleanup(); });

it("limits agent delivery to a verified selection on opted-in tasks", async () => {
  const db = createDb(temporary.connectionString);
  const companyId = randomUUID(), agentId = randomUUID(), issueId = randomUUID(), runId = randomUUID();
  const sourceRunId = randomUUID(), interactionId = randomUUID();
  const description = "Choose an audience.\nDelivery: confirm-selection";
  await db.insert(companies).values({ id: companyId, name: "Test", issuePrefix: "TEST" });
  await db.insert(agents).values({ id: agentId, companyId, name: "Worker", adapterType: "paperclip_runner" });
  await db.insert(issues).values({ id: issueId, companyId, title: "Audience", description });
  const run = { companyId, agentId, nativeIssueId: issueId, status: "running" };
  await db.insert(heartbeatRuns).values([
    { ...run, id: sourceRunId },
    { ...run, id: runId, contextSnapshot: { executionContinuation: { trigger: { sourceRunId, interactionId } } } },
  ]);
  const scope = { companyId, issueId, runId, description, objective: description, semanticToolReceipts: {} };
  const result = { reportedWorkDisposition: "done", summary: "Confirmed: Readers" };
  await validate(db, scope, { reportedWorkDisposition: "blocked" });
  await validate(db, { ...scope, description: null }, result);
  await expect(validate(db, scope, result)).rejects.toThrow("verified board");
  const write = { issueId, key: "draft", format: "markdown", body: "Unrequested" };
  await expect(documentService(db).upsertIssueDocument({ ...write, createdByAgentId: agentId,
    createdByRunId: runId })).rejects.toThrow("Do not write");
  const question = { id: "q", prompt: "Who?", answerMode: "single_select", required: true,
    options: [{ id: "a", label: "Authors" }, { id: "b", label: "Readers" }] };
  await db.insert(issueThreadInteractions).values({
    id: interactionId, companyId, issueId, sourceRunId, kind: "ask_user_questions", status: "answered",
    resolvedByUserId: "board", resolvedAt: new Date(),
    payload: { version: 1, questionSet: { questions: [question] } } as typeof issueThreadInteractions.$inferInsert.payload,
    result: { version: 1, answers: [{ questionId: "q", optionIds: ["b"] }] } as typeof issueThreadInteractions.$inferInsert.result,
  });
  for (const summary of ["Confirmed: Authors", "Confirmed: Readers. Here is a draft.", ""]) {
    await expect(validate(db, scope, { ...result, summary })).rejects.toThrow("Confirmed: Readers");
  }
  await validate(db, { ...scope, lockSources: true, authoritativeDone: true }, result);
  const resultJson = { nativeResult: result, finalizationPhase: "committed" };
  const present = async () => resolveHeartbeatRunResponse({ resultJson,
    verifiedConfirmation: await verifiedConfirmation(db, scope, resultJson),
    finalAgentMessage: { text: "Here is the draft.", channel: "final", sourceEventId: null } });
  expect((await present()).text).toBe(result.summary);
  await db.update(issueThreadInteractions).set({ resolvedByUserId: null, resolvedByAgentId: agentId })
    .where(eq(issueThreadInteractions.id, interactionId));
  await expect(validate(db, scope, result)).rejects.toThrow("verified board");
  expect((await present()).text).toBeNull();
});
