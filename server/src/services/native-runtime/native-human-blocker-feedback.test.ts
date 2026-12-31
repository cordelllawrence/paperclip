import { nativeFailureDiagnostic } from "./native-failure-diagnostic.js";
import { createHash } from "node:crypto";
import { documentService } from "../documents.js";
import { assertCompletionArtifact } from "../completion-document-gate.js";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import * as routing from "../organizational-routing.js";
import { questionResponseDeliveryService } from "../question-response-delivery.js";
import { heartbeatService } from "../heartbeat.js";
import { claimQueuedNativeReviewRun } from "./native-review-dispatch.js";
import { materializeNativeInteractionResponses } from "./native-interaction-bridge.js";
import { nativeResponseIds, getNativeReviewAssignment, readNativeReviewAssignmentContext } from "./native-review-participant.js";
import { NATIVE_STATUS_ARBITER_POLICY_VERSION } from "./status-arbiter.js";
import { commitNativeStatusDecision } from "./status-decision-committer.js";
import { heartbeatRunEvents, authUsers, completionContracts, nativeRunResults, workAssessments, nativeRunFinalizations, companyDecisionModels, projects, agentWakeupRequests, agents, approvals, companies, companyMemberships, createDb, decisions, heartbeatRuns, issueApprovals, issueComments, issueQuestionResponseDeliveries, issues, issueThreadInteractions } from "@paperclipai/db";
import type { PrpStructuredRunResult } from "../../vendor/paperclip-runner/index.js";
import { startRecoveryPostgres } from "../../__tests__/helpers/recovery-postgres.js";
import { assertNativeHumanBlockerRequest } from "./native-human-blocker-feedback.js";
import { PaperclipRunnerToolAuthority } from "./paperclip-runner-tool-authority.js";
import { nativeCompletionFeedback } from "./native-completion-feedback.js";
import { issueThreadInteractionService } from "../issue-thread-interactions.js";

const report: PrpStructuredRunResult = {
  schema: "paperclip.run_result.v1", reportedWorkDisposition: "blocked", summary: "Choose the release path.",
  completionClaim: { contractRevision: "test", objectiveSatisfied: false, criteria: [],
    remainingWork: [{ description: "Wait for the release decision", blocksCompletion: true }] },
  blocker: { owner: { kind: "user", name: "release-owner" }, scope: "task_wide",
    reasonCode: "product_decision_required", unblockAction: "Choose upgrade or defer" },
  evidence: [], verification: [], artifacts: [], attentionRequests: [],
};

describe("human blocker request admission", () => {
  let temporary: Awaited<ReturnType<typeof startRecoveryPostgres>>;
  let db: ReturnType<typeof createDb>;
  beforeAll(async () => { temporary = await startRecoveryPostgres("human-blocker-feedback-"); db = createDb(temporary.connectionString); });
  afterAll(async () => { await temporary?.cleanup(); });

  it("distinguishes timeouts from rejected finishes and ignores stale or unrelated evidence", async () => {
    const { companyId, agentId, runId } = await fixture();
    const missing = "native_finalization_missing: session returned no semantic result";
    const diagnose = (company = companyId) => nativeFailureDiagnostic(db, company, runId, missing);
    const event = (seq: number, name: string, output: string) => db.insert(heartbeatRunEvents).values({
      companyId, agentId, runId, seq, eventType: "tool.execution.completed",
      payload: { prpEvent: { payload: { name, output } } },
    });
    expect(await nativeFailureDiagnostic(db, companyId, runId, "native session timed out after 600000ms"))
      .toMatchObject({ failureCause: "native_turn_timeout", summary: expect.stringContaining("600s") });
    await event(1, "paperclip_finish", "invalid");
    expect(await diagnose()).toBeNull();
    await event(2, "paperclip_finish", JSON.stringify({ success: false,
      contentItems: [{ text: "The assignee must save a nonempty task document keyed private-key" }] }));
    const failure = await diagnose();
    expect(failure?.failureCause).toBe("completion_document_rejected");
    expect(JSON.stringify(failure)).not.toContain("private-key");
    expect(await diagnose(randomUUID())).toBeNull();
    await event(3, "paperclip_write_document", "{}");
    expect(await diagnose()).toBeNull();
  });

  it("enforces local outputs separately from a sibling research input", async () => {
    const { companyId, agentId, issueId, runId } = await fixture();
    const parentId = randomUUID();
    const check = (description: string, objective?: string) => assertCompletionArtifact({
      db, runId, objective, issue: { id: issueId, companyId, assigneeAgentId: agentId, description, parentId },
    });
    const input = "Before drafting, read the memo: it is saved as a task document with key research_memo on task " + randomUUID();
    const brief = "Save a task document with key campaign_copy.\n\n" + input;
    expect(await check(brief)).toMatchObject({ ok: false, details: { key: "campaign_copy" } });
    await documentService(db).upsertIssueDocument({
      issueId, key: "campaign_copy", format: "markdown", body: "Draft.", createdByAgentId: agentId, createdByRunId: runId,
    });
    expect(await check(brief)).toEqual({ ok: true });
    expect(await check("Read the document keyed notes, then save a document keyed campaign_copy.")).toEqual({ ok: true });
    expect(await check("Read the memo before producing a document with key review.")).toMatchObject({
      ok: false, details: { key: "review" },
    });
    expect(await check(brief, "Save a document keyed appendix.")).toMatchObject({ ok: false, details: { key: "appendix" } });
    expect(await check(brief + ". Save another document with key research_memo.")).toMatchObject({
      ok: false, details: { key: "research_memo" },
    });
  });

  it("requires a successful retry on the failed document for a native-only run", async () => {
    const { companyId, agentId, issueId, runId } = await fixture();
    const docs = documentService(db);
    const save = (key: string) => docs.upsertIssueDocument({
      issueId, key, format: "markdown", body: "Approved copy.", createdByAgentId: agentId, createdByRunId: runId,
    });
    const check = () => assertCompletionArtifact({ db, runId,
      issue: { id: issueId, companyId, assigneeAgentId: agentId, description: null, parentId: null },
    });
    const event = (seq: number, target: string, output: object) => db.insert(heartbeatRunEvents).values({
      companyId, agentId, runId, seq, eventType: "tool.execution.completed",
      payload: { prpEvent: { payload: { name: "paperclip_write_document",
        target: "document:" + createHash("sha256").update(JSON.stringify([null, target])).digest("hex"), status: "completed", output: JSON.stringify(output) } } },
    });
    const applied = async (key: string) => {
      await save(key);
      const doc = await docs.getIssueDocumentByKey(issueId, key, { companyId });
      return { disposition: "applied", document: { key, latestRevisionId: doc!.latestRevisionId } };
    };
    await event(1, "plan", { success: false });
    await event(2, "copy", await applied("copy"));
    expect((await check()).ok).toBe(false);
    await event(3, "plan", {});
    expect((await check()).ok).toBe(false);
    await event(4, "plan", { disposition: "applied", document: { key: "plan", latestRevisionId: randomUUID() } });
    expect((await check()).ok).toBe(false);
    const plan = await applied("plan");
    await event(5, "plan", { disposition: "applied", document: { key: "plan", latestRevisionId: randomUUID() } });
    expect((await check()).ok).toBe(false);
    await event(6, "plan", plan);
    expect((await check()).ok).toBe(true);
  });

  async function fixture() {
    const companyId = randomUUID(), issueId = randomUUID(), agentId = randomUUID(), runId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Release", issuePrefix: `R${companyId.slice(0, 8)}` });
    await db.insert(agents).values({ id: agentId, companyId, name: "Worker", status: "active", adapterType: "paperclip_runner" });
    await db.insert(issues).values({ id: issueId, companyId, title: "Prepare release", status: "in_progress", assigneeAgentId: agentId });
    await db.insert(heartbeatRuns).values({ id: runId, companyId, agentId, nativeIssueId: issueId,
      runtimeMode: "native", status: "running", contextSnapshot: { issueId } });
    await db.update(issues).set({ executionRunId: runId }).where(eq(issues.id, issueId));
    await db.insert(companyMemberships).values({ companyId, principalType: "user", principalId: "release-owner", status: "active" });
    return { companyId, issueId, agentId, runId, conversationMode: false };
  }

  async function question(binding: Awaited<ReturnType<typeof fixture>>) {
    const [request] = await db.insert(issueThreadInteractions).values({ companyId: binding.companyId, issueId: binding.issueId,
      sourceRunId: binding.runId, createdByAgentId: binding.agentId, kind: "ask_user_questions", status: "pending",
      effectiveResolverPolicy: "human_only", continuationPolicy: "wake_assignee", payload: { version: 1, questions: [{
        id: "path", prompt: "Choose the release path", selectionMode: "single", required: true,
        options: [{ id: "upgrade", label: "Upgrade" }, { id: "defer", label: "Defer" }],
      }] },
    }).returning();
    return request!;
  }

  const cited = (kind: string, id: string): PrpStructuredRunResult => ({ ...report, evidence: [{ ref: `${kind}:${id}` }] });

  it("keeps role guidance without inference and sends real questions only in scope", async () => {
    const b = await fixture();
    const project = randomUUID(), boss = randomUUID();
    await db.insert(projects).values({id:project,companyId:b.companyId,name:"Trial"});
    await db.update(issues).set({projectId:project,description:"Internal draft only."}).where(eq(issues.id,b.issueId));
    const profile = {company:b.companyId,project,name:"Trial",mode:"enforced",decisions:["Short copy"],
      roles:{[b.agentId]:["Writer","Draft only",boss],[boss]:["Lead","Set priorities"]}};
    const read = async () => JSON.stringify(profile);
    await db.insert(companyDecisionModels).values({ companyId: b.companyId, localAdviceMode: "enforced" });
    vi.stubEnv("PAPERCLIP_DECISION_URL", "http://local.example/v1/systemone");
    vi.stubEnv("PAPERCLIP_DECISION_MODEL", "test-model");
    const sender = vi.spyOn(globalThis,"fetch").mockResolvedValueOnce(Response.json({answers:{route:{type:"choice",choice:"MANAGER"}}}))
      .mockRejectedValueOnce(Error("timeout"));
    const q = {question:"Which competing deadline matters most?",options:["Hero","Social"],recommendation:"Hero"};
    try {
      expect((await routing.organizationalRouting(db,b,"start",undefined,read))?.prompt).toContain("Lead");
      await db.update(issues).set({description:"Internal-only plan. Draft copy only. Decide and justify the proposed schedule."}).where(eq(issues.id,b.issueId));
      const start = await routing.organizationalRouting(db,b,"start",undefined,read);
      expect(start?.prompt).toContain("Draft only");
      expect(start?.prompt).toContain("proposed dates");
      expect(start?.prompt).toContain("explicit human");
      expect(start?.managerId).toBeUndefined();
      expect(await routing.organizationalRouting(db,b,"native",q,read)).toBeNull();
      expect(await routing.organizationalRouting(db,b,"card",q,read)).toBeNull();
      expect(await routing.organizationalRouting(db,b,"start",undefined,async () => JSON.stringify({...profile,mode:"shadow"}))).toBeNull();
      await db.update(issues).set({description:"Internal draft only."}).where(eq(issues.id,b.issueId));
      expect(await routing.organizationalRouting(db,{...b, companyId:randomUUID()},"card",q,read)).toBeNull();
      expect(sender).not.toHaveBeenCalled();
      expect((await routing.organizationalRouting(db,b,"card",q,read))?.managerId).toBe(boss);
      expect(JSON.parse(JSON.parse(String(sender.mock.calls[0]?.[1]?.body)).state)).toMatchObject({...q,manager:"Lead",decisions:["Short copy"]});
      expect((await routing.organizationalRouting(db,b,"card",q,read))?.managerId).toBeUndefined();
      await db.update(issues).set({visibility:"private"}).where(eq(issues.id,b.issueId));
      expect(await routing.organizationalRouting(db,b,"card",q,read)).toBeNull();
      expect(sender).toHaveBeenCalledTimes(2);
    } finally { sender.mockRestore(); vi.unstubAllEnvs(); }
  });

  it("issues a single addressed wake on manager consultation and preserves the worker", async () => {
    const binding = await fixture();
    const managerId = randomUUID();
    await db.insert(agents).values({ id: managerId, companyId: binding.companyId, name: "Manager", status: "idle", adapterType: "paperclip_runner" });
    const project = randomUUID();
    await db.insert(projects).values({ id: project, companyId: binding.companyId, name: "Editorial" });
    await db.update(agents).set({ reportsTo: managerId }).where(eq(agents.id, binding.agentId));
    await db.update(issues).set({ projectId: project, description: "Internal draft only. Resolve competing priorities." })
      .where(eq(issues.id, binding.issueId));
    const directory = await mkdtemp(join(tmpdir(), "editorial-profile-"));
    const path = join(directory, "decisions.json");
    const classifier = vi.spyOn(globalThis, "fetch").mockImplementation(async url => {
      if (String(url) !== "http://example.test/v1/systemone") throw Error("unexpected request");
      return Response.json({ answers: { route: { type: "choice", choice: "MANAGER" } } });
    });
    try {
      await writeFile(path, JSON.stringify({
        mode: "enforced", company: binding.companyId, project, name: "Editorial",
        roles: { [binding.agentId]: ["Writer", "Draft only"], [managerId]: ["Editor", "Choose editorial priorities"] },
        decisions: ["Drafts stay internal"],
      }));
      vi.stubEnv("PAPERCLIP_ORGANIZATIONAL_PROFILE_PATH", path);
      vi.stubEnv("PAPERCLIP_DECISION_URL", "http://example.test/v1/systemone");
      vi.stubEnv("PAPERCLIP_DECISION_MODEL", "example");
      const request = { question: "Which competing deadline takes priority?" };
      expect((await routing.organizationalRouting(db, binding, "card", request))?.managerId).toBeUndefined();
      expect(classifier).not.toHaveBeenCalled();
      await db.insert(companyDecisionModels).values({ companyId: binding.companyId, localAdviceMode: "enforced" });
      const authority = new PaperclipRunnerToolAuthority(db, binding);
      const call = { tool: "request_human_input", callId: randomUUID(), arguments: {
        idempotencyKey: "draft-priority", interactionKind: "questions", title: "Manager consultation",
        prompt: "Recommend hero first.", continuationPolicy: "wake_assignee",
        payload: { questionSet: { schema: "paperclip.question_set.v1", questions: [{ id: "priority",
          prompt: "Which competing deadline takes priority?", answerMode: "single_select", required: true,
          options: [{ id: "hero", label: "Hero" }, { id: "social", label: "Social" }],
        }] } },
      } };
      const saved = await authority.execute(call) as { interaction: { id: string; addresseeAgentId: string } };
      expect(saved.interaction.addresseeAgentId).toBe(managerId);
      await authority.execute({ ...call, callId: randomUUID() });
      expect(JSON.parse(JSON.parse(String(classifier.mock.calls[0]?.[1]?.body)).state)).toMatchObject({
        role: "Writer", manager: "Editor", project: "Editorial", ...request,
      });
      classifier.mockRestore();
      const wakes = await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.agentId, managerId));
      expect(wakes).toMatchObject([{ reason:"interaction_pending", payload:{ interactionId:saved.interaction.id } }]);
      expect((await db.select().from(issues).where(eq(issues.id,binding.issueId)))[0]?.assigneeAgentId).toBe(binding.agentId);
      const { companyId, issueId, runId: workerRun } = binding;
      await db.insert(authUsers).values({ id: "release-owner", name: "Owner", email: "owner@example.test",
        createdAt: new Date(), updatedAt: new Date() }).onConflictDoNothing();
      const heartbeat = heartbeatService(db, { runStartHandover: { isYielding: () => true, refreshIfStale: () => null } });
      const dispatch = () => heartbeat.dispatchPendingNativeStatusWakeups({ companyId });
      expect(await dispatch()).toMatchObject({ deferred: 1 });
      const contractId = randomUUID(), resultId = randomUUID(), assessmentId = randomUUID();
      const [issue] = await db.select().from(issues).where(eq(issues.id, issueId));
      await db.insert(completionContracts).values({ id: contractId, companyId, issueId, revision: 1,
        schemaVersion: "paperclip.completion-contract.v1", policyVersion: "test", risk: "standard",
        completionAuthority: "server_arbiter", incompleteCriteriaPolicy: "preserve_non_terminal",
        contractJson: { revision: "1", objective: issue!.title, criteria: [] },
        canonicalSha256: contractId, createdByActorType: "system", createdByActorId: "test" });
      await db.update(heartbeatRuns).set({ completionContractId: contractId, completionContractSha256: contractId })
        .where(eq(heartbeatRuns.id, workerRun));
      await db.insert(nativeRunResults).values({ id: resultId, companyId, issueId, runId: workerRun,
        completionContractId: contractId, serverFingerprint: resultId, schemaStatus: "accepted", resultJson: {}, canonicalSha256: resultId });
      await db.insert(workAssessments).values({ id: assessmentId, companyId, issueId, runId: workerRun, contractId, resultId,
        triggerKind: "native_result", triggerActorCompanyId: companyId, priorIssueStatus: issue!.status,
        priorStatusVersion: issue!.statusVersion, policyVersion: "test", assessmentJson: {}, inputDigest: assessmentId });
      await db.insert(nativeRunFinalizations).values({ companyId, issueId, runId: workerRun, phase: "arbitrating", resultId });
      await commitNativeStatusDecision({ db, companyId, issueId, runId: workerRun, assessmentId,
        priorStatus: issue!.status, priorStatusVersion: issue!.statusVersion, priorDecisionId: issue!.lastStatusDecisionId,
        decision: { policyVersion: NATIVE_STATUS_ARBITER_POLICY_VERSION, statusAction: "in_review", toStatus: "in_review",
          reasonCode: "review_requested", unblockDescriptor: null, effects: [] } });
      await db.update(heartbeatRuns).set({ status: "succeeded", finishedAt: new Date() }).where(eq(heartbeatRuns.id, workerRun));
      await db.update(issues).set({ executionRunId: null }).where(eq(issues.id, issueId));
      expect(await dispatch()).toMatchObject({ dispatched: 1 });
      await dispatch();
      const queued = (await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.agentId, managerId)));
      expect(queued).toHaveLength(1);
      const run = queued[0]!;
      const runId = run.id;
      const contextSnapshot = run.contextSnapshot;
      const nativeReview = readNativeReviewAssignmentContext(contextSnapshot)!;
      expect(nativeReview).toMatchObject({ nativeConsultation: true, nativeReviewInteractionId: saved.interaction.id });
      await db.update(heartbeatRuns).set({ runtimeMode: "native", nativeIssueId: issueId }).where(eq(heartbeatRuns.id, runId));
      expect(await claimQueuedNativeReviewRun(db, { run, agentNameKey: "manager", claimedAt: new Date(), claimValues: {} }))
        .toMatchObject({ status: "running" });
      const assignment = await getNativeReviewAssignment(db, { companyId, issueId, agentId: managerId, contextSnapshot, actingRunId: runId });
      expect(assignment?.interaction.id).toBe(saved.interaction.id);
      const pendingId = saved.interaction.id;
      const otherId = randomUUID();
      expect(nativeResponseIds(pendingId, [otherId, pendingId, otherId], assignment)).toEqual([otherId]);
      expect(nativeResponseIds(pendingId, [], null)).toEqual([pendingId]);
      const bindingInput = { db, companyId, issueId, runId, agentId: managerId };
      await expect(materializeNativeInteractionResponses({ ...bindingInput, interactionIds: [pendingId] }))
        .rejects.toThrow("has no authorized resolver");
      expect(await materializeNativeInteractionResponses({
        ...bindingInput, interactionIds: nativeResponseIds(pendingId, [pendingId], assignment),
      })).toEqual([]);
      expect((await db.select().from(issues).where(eq(issues.id,issueId)))[0])
        .toMatchObject({ assigneeAgentId: binding.agentId, executionRunId: runId });
      await db.update(issues).set({ executionRunId: null }).where(eq(issues.id, issueId));
      await expect(issueThreadInteractionService(db).answerQuestions(
        { id: issueId, companyId }, saved.interaction.id,
        { answers: [{ questionId: "priority", optionIds: ["hero"] }] }, { agentId: managerId, runId },
      )).rejects.toThrow("no longer current");
      await db.update(issues).set({ executionRunId: runId }).where(eq(issues.id, issueId));
      const manager = new PaperclipRunnerToolAuthority(db, {
        companyId, issueId, runId, agentId: managerId, nativeReview, apiUrl: "http://paperclip.test",
      });
      expect(manager.definitions().map(t => t.name)).toContain("answer_consultation");
      await expect(manager.execute({ tool: "resolve_review", callId: randomUUID(), arguments: {decision:"accept"} })).rejects.toThrow();
      vi.stubEnv("PAPERCLIP_AGENT_JWT_SECRET", randomUUID());
      const respond = vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
        expect(String(url)).toBe(`http://paperclip.test/api/issues/${issueId}/interactions/${saved.interaction.id}/respond`);
        const answered = await issueThreadInteractionService(db).answerQuestions(
          { id: issueId, companyId }, saved.interaction.id, JSON.parse(String(init?.body)), { agentId: managerId, runId });
        expect(answered).toMatchObject({ status:"answered", resolvedByAgentId:managerId });
        return Response.json(answered);
      });
      try {
        const answer = () => manager.execute({ tool: "answer_consultation", callId: randomUUID(), arguments: { optionId: "hero" } });
        await expect(answer()).resolves.toMatchObject({ status: "answered" });
        await expect(answer()).resolves.toMatchObject({ deduplicated: true });
        await expect(manager.execute({ tool: "answer_consultation", callId: randomUUID(),
          arguments: { optionId: "social" } })).rejects.toThrow("different answer");
        expect(respond).toHaveBeenCalledTimes(1);
        expect(await getNativeReviewAssignment(db, { companyId, issueId, agentId: managerId, contextSnapshot })).toBeNull();
      } finally { respond.mockRestore(); vi.unstubAllEnvs(); }
      expect(await db.select().from(issueQuestionResponseDeliveries)
        .where(eq(issueQuestionResponseDeliveries.interactionId,saved.interaction.id))).toHaveLength(1);
      const delivery = questionResponseDeliveryService(db, { heartbeat });
      await delivery.deliver(saved.interaction.id);
      await delivery.deliver(saved.interaction.id);
      const workerWakes = await db.select().from(agentWakeupRequests)
        .where(eq(agentWakeupRequests.idempotencyKey, "question-response:" + saved.interaction.id));
      expect(workerWakes).toMatchObject([{ agentId: binding.agentId, status: "deferred_issue_execution" }]);
      await db.update(heartbeatRuns).set({ status: "succeeded", finishedAt: new Date() }).where(eq(heartbeatRuns.id, runId));
      await db.insert(nativeRunFinalizations).values({ companyId, issueId, runId, phase: "committed" });
      await db.update(issues).set({ executionRunId: null, executionAgentNameKey: null, executionLockedAt: null })
        .where(eq(issues.id, issueId));
      const resume = () => heartbeat.resumeDeferredExecutionReceipts({ companyId, requestId: workerWakes[0]!.id });
      await resume();
      await resume();
      const continuations = (await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.agentId, binding.agentId)))
        .filter(r => r.id !== workerRun);
      expect(continuations).toMatchObject([{ status: "queued", contextSnapshot: { interactionId: saved.interaction.id } }]);
      // Model execution is simulated. Persistence and completion checks use the new company.
      const docs = documentService(db);
      const key = "editorial-priority";
      const brief = "Save a task document keyed " + key;
      await db.update(issues).set({ description: brief }).where(eq(issues.id, issueId));
      const check = () => assertCompletionArtifact({
        db, runId: continuations[0]!.id,
        issue: { id: issueId, companyId, assigneeAgentId: binding.agentId, description: brief, parentId: null },
      });
      expect(await check()).toMatchObject({
        ok: false, code: "completion_missing_document",
        message: expect.stringMatching(/keyed editorial-priority.*workspace file does not count.*write_document.*baseRevisionId/),
      });
      await docs.upsertIssueDocument({
        issueId, key, format: "markdown", body: "Hero first.",
        createdByAgentId: binding.agentId, createdByRunId: continuations[0]!.id,
      });
      expect(await docs.getIssueDocumentByKey(issueId, key, { companyId })).toMatchObject({ body: "Hero first." });
      expect(await check()).toEqual({ ok: true });
    } finally {
      classifier.mockRestore();
      vi.unstubAllEnvs();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("accepts the saved native question and reuses its receipt without another card", async () => {
    const binding = await fixture();
    const authority = new PaperclipRunnerToolAuthority(db, binding);
    const call = { tool: "request_human_input", callId: randomUUID(), arguments: {
      idempotencyKey: "release-path", interactionKind: "questions", title: "Choose release path",
      prompt: "Upgrade changes the deployment. Defer keeps the current version. Choose one path.",
      continuationPolicy: "wake_assignee",
      payload: { questionSet: { schema: "paperclip.question_set.v1", questions: [{ id: "path",
        prompt: "Which release path should I use?", answerMode: "single_select", required: true,
        options: [{ id: "upgrade", label: "Upgrade" }, { id: "defer", label: "Defer" }],
      }] } },
    } };
    await expect(authority.execute({
      ...call,
      callId: randomUUID(),
      arguments: { ...call.arguments, resolverPolicy: "human_only" },
    })).rejects.toMatchObject({ status: 422, details: { code: "interaction_agent_human_only_disallowed" } });
    const saved = await authority.execute(call) as { interaction: { id: string; effectiveResolverPolicy: string } };
    expect(saved.interaction.effectiveResolverPolicy).toBe("anyone");
    await expect(assertNativeHumanBlockerRequest(db, binding, cited("interaction", saved.interaction.id))).resolves.toBeUndefined();
    await expect(nativeCompletionFeedback(db, binding.runId, cited("interaction", saved.interaction.id))).resolves.toContain(`Pending request: ${saved.interaction.id}`);
    await expect(authority.execute({ ...call, callId: randomUUID() })).resolves.toMatchObject({ interaction: { id: saved.interaction.id } });
    expect(await db.select().from(issueThreadInteractions).where(eq(issueThreadInteractions.issueId, binding.issueId))).toHaveLength(1);
    await db.update(heartbeatRuns).set({ status: "succeeded", finishedAt: new Date() }).where(eq(heartbeatRuns.id, binding.runId));
    await db.update(issues).set({ status: "blocked", executionRunId: null }).where(eq(issues.id, binding.issueId));
    const answered = await issueThreadInteractionService(db).answerQuestions({ id: binding.issueId, companyId: binding.companyId },
      saved.interaction.id, { answers: [{ questionId: "path", optionIds: ["defer"] }] }, { userId: "release-owner" });
    expect(answered).toMatchObject({ status: "answered", resolvedByUserId: "release-owner" });
    expect(await db.select().from(issueQuestionResponseDeliveries).where(eq(issueQuestionResponseDeliveries.interactionId, saved.interaction.id)))
      .toHaveLength(1);
    await expect(assertNativeHumanBlockerRequest(db, binding, cited("interaction", saved.interaction.id))).rejects.toThrow("request_human_input");
  });

  it.each([
    { status: "answered" }, { status: "rejected" }, { status: "cancelled" },
    { dismissedAt: new Date("2020-01-01") },
    { continuationPolicy: "none" }, { continuationPolicy: "wake_assignee_on_accept" },
    { addresseeUserId: "another-user" }, { kind: "suggest_tasks" },
    { kind: "request_confirmation", effectiveResolverPolicy: "anyone" as const },
  ])("rejects a request that cannot answer and resume this human blocker: %j", async patch => {
    const binding = await fixture(), saved = await question(binding);
    await db.update(issueThreadInteractions).set(patch).where(eq(issueThreadInteractions.id, saved.id));
    await expect(assertNativeHumanBlockerRequest(db, binding, cited("interaction", saved.id))).rejects.toThrow("request_human_input");
  });

  it("does not accept an uncited question or evidence of completed work", async () => {
    const binding = await fixture(), saved = await question(binding);
    await expect(assertNativeHumanBlockerRequest(db, binding, report)).rejects.toThrow("request_human_input");
    const criteria = [{ criterionId: "decision", status: "satisfied" as const, evidenceRefs: [`interaction:${saved.id}`] }];
    await expect(assertNativeHumanBlockerRequest(db, binding, { ...report,
      completionClaim: { ...report.completionClaim, criteria } })).rejects.toThrow("request_human_input");
    await expect(assertNativeHumanBlockerRequest(db, binding, { ...report,
      completionClaim: { ...report.completionClaim, criteria: [{ ...criteria[0]!, status: "not_satisfied" }] } })).resolves.toBeUndefined();
  });

  it("rejects another task, company, or agent's request", async () => {
    const binding = await fixture(), other = await fixture(), saved = await question(other);
    await expect(assertNativeHumanBlockerRequest(db, binding, cited("interaction", saved.id))).rejects.toThrow("request_human_input");
    await db.update(issueThreadInteractions).set({ companyId: binding.companyId, issueId: binding.issueId })
      .where(eq(issueThreadInteractions.id, saved.id));
    await expect(assertNativeHumanBlockerRequest(db, binding, cited("interaction", saved.id))).rejects.toThrow("request_human_input");
    await db.update(issueThreadInteractions).set({ createdByAgentId: binding.agentId, addresseeAgentId: other.agentId })
      .where(eq(issueThreadInteractions.id, saved.id));
    await expect(assertNativeHumanBlockerRequest(db, binding, cited("interaction", saved.id))).rejects.toThrow("request_human_input");
  });

  it("reuses a prior run's active question but rejects it after later human direction", async () => {
    const binding = await fixture(), saved = await question(binding);
    await db.update(issueThreadInteractions).set({ sourceRunId: null }).where(eq(issueThreadInteractions.id, saved.id));
    await expect(assertNativeHumanBlockerRequest(db, binding, cited("interaction", saved.id))).resolves.toBeUndefined();
    await db.insert(issueComments).values({ companyId: binding.companyId, issueId: binding.issueId,
      authorUserId: "release-owner", authorType: "user", body: "Keep the current version.", createdAt: new Date(saved.createdAt.getTime() + 1) });
    await expect(assertNativeHumanBlockerRequest(db, binding, cited("interaction", saved.id))).rejects.toThrow("request_human_input");
  });

  it("accepts an explicitly linked pending approval and rejects a resolved approval", async () => {
    const binding = await fixture();
    const [saved] = await db.insert(approvals).values({ companyId: binding.companyId, type: "release",
      requestedByAgentId: binding.agentId, status: "pending", payload: {} }).returning();
    await expect(assertNativeHumanBlockerRequest(db, binding, cited("approval", saved!.id))).rejects.toThrow("request_human_input");
    await db.insert(issueApprovals).values({ companyId: binding.companyId, issueId: binding.issueId, approvalId: saved!.id });
    await expect(assertNativeHumanBlockerRequest(db, binding, cited("approval", saved!.id))).resolves.toBeUndefined();
    await db.update(approvals).set({ status: "approved" }).where(eq(approvals.id, saved!.id));
    await expect(assertNativeHumanBlockerRequest(db, binding, cited("approval", saved!.id))).rejects.toThrow("request_human_input");
  });

  it("accepts an open decision with continuation, then rejects expiry or a completed decision", async () => {
    const binding = await fixture();
    const [saved] = await db.insert(decisions).values({ companyId: binding.companyId, originIssueId: binding.issueId,
      originAgentId: binding.agentId, originRunId: binding.runId, title: "Release path", body: "Choose a path",
      options: [], signedSpec: "test", targetSnapshots: {}, expiresAt: new Date("2099-01-01"), continuationPolicy: "wake_origin_agent" }).returning();
    await expect(assertNativeHumanBlockerRequest(db, binding, cited("decision", saved!.id))).resolves.toBeUndefined();
    for (const patch of [{ continuationPolicy: "none" }, { expiresAt: new Date("2020-01-01") }, { status: "decided" }]) {
      await db.update(decisions).set({ continuationPolicy: "wake_origin_agent", expiresAt: new Date("2099-01-01"), status: "open", ...patch })
        .where(eq(decisions.id, saved!.id));
      await expect(assertNativeHumanBlockerRequest(db, binding, cited("decision", saved!.id))).rejects.toThrow("request_human_input");
    }
  });

  it("preserves non-human blockers and non-blocked reports", async () => {
    const binding = await fixture();
    for (const kind of ["agent", "system"] as const) {
      await expect(assertNativeHumanBlockerRequest(db, binding, { ...report,
        blocker: { ...report.blocker!, owner: { kind, name: "Dependency" } } })).resolves.toBeUndefined();
    }
    await expect(assertNativeHumanBlockerRequest(db, binding, { ...report, reportedWorkDisposition: "yielded" })).resolves.toBeUndefined();
  });
});
