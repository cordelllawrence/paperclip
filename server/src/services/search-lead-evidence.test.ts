import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { agents, companies, createDb, heartbeatRuns, issues, toolApplications, toolConnections, toolInvocations } from "@paperclipai/db";
import { startRecoveryPostgres } from "../__tests__/helpers/recovery-postgres.js";
import { resolveHeartbeatRunResponse } from "./heartbeat-run-summary.js";
import { validateToolContent } from "./tool-content-guards.js";
import { validateNativeDeliverableEvidence } from "./native-runtime/native-deliverable-feedback.js";
import { SearchScopeReview, checkSearchLead, searchLeadChoices, searchReceipt, verifiedLeadPresentation } from "./search-lead-evidence.js";

const connection = randomUUID(), id = randomUUID();
const hits = [{ title: "First", url: "https://example.org/one" }, { title: "Second", url: "https://example.org/two" }];
const lead = "Unverified search lead\nFirst\nhttps://example.org/one";
async function receipt(results = hits) {
  const content = JSON.stringify({ status: results.length ? "ok" : "no_results", results });
  const { auditValue, summary } = await validateToolContent({ direction: "result", value: {
    content, data: { content: [{ type: "text", text: content }], isError: false, structuredContent: null },
  } });
  return { id, resultHash: summary.sha256!, resultSummary: searchReceipt(summary, id, connection, auditValue) };
}

describe("search lead provenance", () => {
  let temporary: Awaited<ReturnType<typeof startRecoveryPostgres>>;
  beforeAll(async () => {
    vi.stubEnv("PAPERCLIP_EXTERNAL_FETCH_CONNECTION_IDS", connection);
    temporary = await startRecoveryPostgres("search-lead-");
  });
  afterAll(async () => { vi.unstubAllEnvs(); await temporary?.cleanup(); });

  it.each([{ items: hits }, { items: [] }])("reviews a categorical denial once after authorized search", ({ items }) => {
    const review = new SearchScopeReview();
    const claim = "The institution does not have an official system for providers.";
    const result = { data: { isError: false }, content: JSON.stringify({
      status: items.length ? "ok" : "no_results", results: items,
    }) };
    expect(review.observe(randomUUID(), result)).toBeUndefined();
    expect(review.observe(connection, { ...result, data: { isError: true } })).toBeUndefined();
    expect(review.review(claim)).toBeUndefined();
    expect(review.observe(connection, result)).toContain("specific audience");
    expect(review.review("I could not verify registration from this page.")).toBeUndefined();
    expect(review.review(claim)).toContain("cannot establish absence");
    expect(review.review(claim)).toBeUndefined();
  });

  it("distinguishes no hits, expired evidence, and a mismatched pair", async () => {
    expect(checkSearchLead([await receipt([])], lead)).toContain("no results");
    const row = await receipt();
    expect(checkSearchLead([row], lead)).toBeNull();
    for (const summary of [lead.replace("First", "Second"), lead.replace("org", "com"), lead + " official"]) {
      expect(checkSearchLead([row], summary)).toContain("without searching again");
    }
    expect(checkSearchLead([{ ...row, id: randomUUID() }], lead)).toBeTruthy();
    expect(checkSearchLead([{ ...row, resultHash: "different" }], lead)).toContain("available");
    expect(checkSearchLead([{ ...row, resultSummary: { ...row.resultSummary, contentDeletedAt: "deleted" } }], lead)).toContain("available");
    expect(searchReceipt({ summary: lead, sha256: "hash" }, id, connection, { content: lead }).searchLeadHashesV1).toBeUndefined();
  });

  it("scopes the correction and locked decision to an allowed call and pins publication", async () => {
    const db = createDb(temporary.connectionString);
    const companyId = randomUUID(), agentId = randomUUID(), issueId = randomUUID(), runId = randomUUID(), applicationId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Test", issuePrefix: "TEST" });
    await db.insert(agents).values({ id: agentId, companyId, name: "Worker", adapterType: "paperclip_runner" });
    await db.insert(issues).values({ id: issueId, companyId, title: "Research" });
    await db.insert(heartbeatRuns).values({ id: runId, companyId, agentId, nativeIssueId: issueId, status: "running" });
    await db.insert(toolApplications).values({ id: applicationId, companyId, name: "Research", type: "mcp_http" });
    await db.insert(toolConnections).values({ id: connection, companyId, applicationId, uid: randomUUID(), name: "Search", transport: "mcp_remote" });
    const scope = { companyId, runId, issueId, description: "Research\nEvidence: search-lead", objective: "Research", semanticToolReceipts: {} };
    const result = { reportedWorkDisposition: "done", summary: lead };
    await validateNativeDeliverableEvidence(db, { ...scope, description: null }, result);
    await validateNativeDeliverableEvidence(db, scope, { reportedWorkDisposition: "blocked" });
    await db.insert(toolInvocations).values({ ...await receipt(), companyId, agentId, issueId, runId,
      toolName: "search", connectionId: connection, riskLevel: "read", policyDecision: "allow", status: "succeeded" });
    const response = { content: JSON.stringify({ status: "ok", results: hits }), data: { isError: false } };
    const choices = await searchLeadChoices(db, scope, response);
    expect(choices).toHaveLength(2);
    const rule = (literal: string) => ({ ...scope, description: scope.description + "\nLead title contains: " + literal });
    expect(await searchLeadChoices(db, rule("irs"), response)).toEqual([choices[0]]);
    await validateNativeDeliverableEvidence(db, rule("First"), result);
    for (const literal of ["first", "example.org", ".*", "Missing", "", "First\nLead title contains: Second"]) {
      const constrained = rule(literal);
      expect(await searchLeadChoices(db, constrained, response)).toEqual([]);
      await expect(validateNativeDeliverableEvidence(db, constrained, result)).rejects.toThrow(/title/);
      await expect(validateNativeDeliverableEvidence(db, { ...constrained, lockSources: true, authoritativeDone: true }, result)).rejects.toThrow(/title/);
      await validateNativeDeliverableEvidence(db, constrained, { reportedWorkDisposition: "blocked" });
      expect(await verifiedLeadPresentation(db, constrained, { nativeResult: result, finalizationPhase: "committed" })).toBeNull();
    }
    expect(choices[0]).toEqual({ id: expect.stringMatching(/^lead-[a-f0-9]{12}$/), summary: lead });
    expect(choices[1]?.id).not.toBe(choices[0]?.id);
    expect(await searchLeadChoices(db, scope, { ...response, data: { isError: true } })).toEqual([]);
    expect(await searchLeadChoices(db, scope, { ...response, content: response.content.replace("First", "Fake") })).toEqual([choices[1]]);
    await expect(validateNativeDeliverableEvidence(db, scope, { ...result, summary: choices[0]!.id })).rejects.toThrow("without searching");
    for (const key of ["companyId", "issueId", "runId"]) {
      expect(await searchLeadChoices(db, { ...scope, [key]: randomUUID() }, response)).toEqual([]);
      await expect(validateNativeDeliverableEvidence(db, { ...scope, [key]: randomUUID() }, result)).rejects.toThrow("available");
    }
    await expect(validateNativeDeliverableEvidence(db, scope, { ...result, summary: "Invented" })).rejects.toThrow("without searching");
    await validateNativeDeliverableEvidence(db, { ...scope, lockSources: true, authoritativeDone: true }, result);
    const resultJson = { nativeResult: result, finalizationPhase: "committed" };
    const present = async () => resolveHeartbeatRunResponse({ resultJson,
      verifiedSearchLead: await verifiedLeadPresentation(db, scope, resultJson),
      finalAgentMessage: { text: "Official https://invented.example/", channel: "final", sourceEventId: null } });
    expect((await present()).text).toBe(lead);
    await db.update(toolInvocations).set({ policyDecision: "deny" }).where(eq(toolInvocations.id, id));
    expect(await searchLeadChoices(db, scope, response)).toEqual([]);
    expect((await present()).text).toBeNull();
  });
});
