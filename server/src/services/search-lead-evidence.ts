import { createHash } from "node:crypto";
import { and, eq, inArray } from "drizzle-orm";
import { toolInvocations as calls, type Db } from "@paperclipai/db";
import type { ToolRedactedValueSummary } from "@paperclipai/shared";

export function requiresSearchLead(description?: string | null) {
  return description?.split(/\r?\n/).some(line => line.trim() === "Evidence: search-lead") ?? false;
}

function connections() {
  return (process.env.PAPERCLIP_EXTERNAL_FETCH_CONNECTION_IDS ?? "").split(",")
    .map(id => id.trim()).filter(id => /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(id));
}

function digest(id: string, hash: string, summary: string) {
  return createHash("sha256").update(JSON.stringify(["lead-v1", id, hash, summary])).digest("hex");
}

function object(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

// Only the validated MCP envelope is authoritative. Never recover hits from a preview.
export function searchReceipt(summary: ToolRedactedValueSummary, id: string, connection: string | null | undefined,
  audit: unknown): ToolRedactedValueSummary {
  if (!connection || !connections().includes(connection) || !summary.sha256 ||
      summary.contentDeletedAt || summary.redactedFields?.length) return summary;
  const leads = eligibleLeads(audit);
  if (!leads) return summary;
  const hash = summary.sha256;
  return { ...summary, searchLeadHashesV1: leads.map(lead => digest(id, hash, lead)) };
}

function eligibleLeads(audit: unknown) {
  const result = object(audit);
  if (object(result.data).isError !== false || result.error || typeof result.content !== "string" || result.content.length > 16384) return null;
  let payload;
  try { payload = object(JSON.parse(result.content)); } catch { return null; }
  if (!Array.isArray(payload.results) || payload.results.length > 10 ||
      payload.status !== (payload.results.length ? "ok" : "no_results")) return null;
  const leads: string[] = [];
  for (const hit of payload.results) {
    const { title, url } = object(hit);
    if (typeof title !== "string" || !title.trim() || title.length > 200 || /[\p{Cc}<>\[\]]|https?:\/\//iu.test(title) ||
        typeof url !== "string" || url.length > 512 || /[\s<>]/u.test(url) || !URL.canParse(url)) continue;
    const link = new URL(url);
    if (!["https:", "http:"].includes(link.protocol) || link.username || link.password || link.href !== url) continue;
    leads.push("Unverified search lead\n" + title.trim() + "\n" + url);
  }
  return leads.length || !payload.results.length ? leads : null;
}

type Receipt = Pick<typeof calls.$inferSelect, "id" | "resultHash" | "resultSummary">;

export function checkSearchLead(rows: Receipt[], summary: unknown, description?: string | null): string | null {
  const rules = description?.split(/\r?\n/).map(line => line.trim())
    .filter(line => line.startsWith("Lead title contains:")) ?? [];
  const required = rules[0]?.slice("Lead title contains:".length).trim();
  if (rules.length && (rules.length !== 1 || !required || required.length > 200)) {
    return "Invalid lead title condition. Ask for one nonempty literal of at most 200 characters.";
  }
  let available = false;
  let hits = false;
  for (const { id, resultHash, resultSummary: receipt } of rows) {
    if (!resultHash || receipt?.sha256 !== resultHash || receipt.contentDeletedAt || receipt.redactedFields?.length ||
        !Array.isArray(receipt.searchLeadHashesV1)) continue;
    available = true;
    if (!receipt.searchLeadHashesV1.length) continue;
    hits = true;
    if (typeof summary === "string" && summary.length <= 800 &&
        receipt.searchLeadHashesV1.includes(digest(id, resultHash, summary.trim()))) {
      if (required && !summary.trim().split("\n")[1]?.includes(required)) {
        return "The verified title fails the required literal match. Use another qualifying hit from this search or report blocked if none qualifies. Do not search again.";
      }
      return null;
    }
  }
  if (!available) return "No authorized search receipt is available for this run. Report the access gap if search is unavailable.";
  if (!hits) return "Search returned no results. Report the missing lead as unresolved.";
  return 'Use an existing result without searching again. Set the finish summary to exactly three lines: "Unverified search lead", the exact title, then the exact URL from the same hit.';
}

type Scope = {
  companyId: string; issueId: string; runId: string; description?: string | null; lockSources?: boolean;
};

async function authorizedReceipts(db: Db, scope: Scope) {
  const allowed = connections();
  if (!allowed.length) return [];
  const query = db.select({ id: calls.id, resultHash: calls.resultHash, resultSummary: calls.resultSummary })
    .from(calls).where(and(eq(calls.companyId, scope.companyId), eq(calls.issueId, scope.issueId),
      eq(calls.runId, scope.runId), inArray(calls.connectionId, allowed), eq(calls.status, "succeeded"),
      eq(calls.policyDecision, "allow"), eq(calls.riskLevel, "read")));
  return scope.lockSources ? query.for("share") : query;
}

export async function searchLeadProblem(db: Db, scope: Scope, summary: unknown) {
  return checkSearchLead(await authorizedReceipts(db, scope), summary, scope.description);
}

// Provide shortcuts only for results that already satisfy the normal proof check.
// The Runner expands the choice before submission. Validation never accepts IDs.
export async function searchLeadChoices(db: Db, scope: Scope, result: unknown) {
  const leads = eligibleLeads(result);
  if (!leads?.length) return [];
  const rows = await authorizedReceipts(db, scope);
  return leads.flatMap(summary => {
    const row = rows.find(candidate => checkSearchLead([candidate], summary, scope.description) === null);
    if (!row?.resultHash) return [];
    return [{ id: "lead-" + digest(row.id, row.resultHash, summary).slice(0, 12), summary }];
  });
}

export async function verifiedLeadPresentation(db: Db, scope: Scope, json: unknown) {
  const saved = object(json);
  const result = object(saved.nativeResult);
  if (saved.finalizationPhase !== "committed" || result.reportedWorkDisposition !== "done") return undefined;
  const summary = result.summary;
  if (typeof summary !== "string" || await searchLeadProblem(db, scope, summary)) return null;
  return summary.trim();
}

// A matched search envelope is evidence of a lookup, not of what a page
// establishes. Never authorize another call or infer truth from a hit count.
export class SearchScopeReview {
  #observed = false;
  #reviewed = false;

  observe(connectionId: string | undefined, response: unknown) {
    if (!connectionId || !connections().includes(connectionId) || eligibleLeads(response) === null) return;
    this.#observed = true;
    return "Search results are leads. Verify the original page for the specific audience and action. " +
      "Before ruling something out, look for counterexamples using different terms if permitted. " +
      "If the source is silent, say what you could not verify.";
  }

  review(summary: string) {
    if (!this.#observed || this.#reviewed) return;
    const categorical = /\b(?:does not|doesn't|do not|don't) (?:have|offer|provide|support|allow|exist)\b|\b(?:there is no|there are no|no (?:official|formal|public|such) [^.?!\n]{1,90} exists?)\b/i;
    if (!categorical.test(summary)) return;
    this.#reviewed = true;
    return "Check the scope of the negative claim. A missing search hit or a page for another audience cannot establish absence. " +
      "If an authoritative source explicitly rules it out, cite the relevant statement. Otherwise narrow the conclusion to what you could verify. " +
      "Use a different targeted query only if useful and permitted. Resubmit the report after review.";
  }
}
