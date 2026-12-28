import { localModes, readAdviceProfile } from "./local-decision-settings.js";
import { and, eq, isNull } from "drizzle-orm";
import { agents, issues, type Db } from "@paperclipai/db";
import { redactSensitiveText } from "../redaction.js";
import { consultDecisionModel, decisionContext, guidance, type DecisionInput } from "./organizational-decision.js";

type Scope = { companyId: string; agentId: string; issueId: string; runId: string };
type Profile = {
  mode: "shadow" | "enforced"; company: string; project: string; name: string;
  roles: Record<string, [string, string, string?]>; decisions: string[];
};
type Request = { question: string; options?: string[]; recommendation?: string };
export async function organizationalRouting(db: Db, scope: Scope, source: "start" | "native" | "card", request?: Request,
  readProfile = readAdviceProfile) {
  try {
    const config: Profile = JSON.parse(await readProfile());
    if (!["shadow", "enforced"].includes(config.mode) || config.company !== scope.companyId || !Object.hasOwn(config.roles,scope.agentId)) return null;
    const [role, authority, configuredManager] = config.roles[scope.agentId]!;
    const task = async (id: string) => (await db.select({
      title: issues.title, brief: issues.description, parentId: issues.parentId, owner: issues.assigneeAgentId,
    }).from(issues).where(and(eq(issues.id,id),eq(issues.companyId,scope.companyId),eq(issues.projectId,config.project),
      eq(issues.visibility,"open"),isNull(issues.privacyRootIssueId),isNull(issues.conversationAgentId))).limit(1))[0];
    const current = await task(scope.issueId);
    if (!current || current.owner !== scope.agentId || !current.brief) return null;
    const parent = current.parentId ? await task(current.parentId) : null;
    if (current.parentId && !parent) return null;
    const internal = /\binternal (draft|exercise)\b/i.test(current.brief + " " + (parent?.brief ?? ""));
    // Role boundaries apply to every scoped assignment. Keep inference and
    // addressed consultations behind the narrower internal-work gate.
    const boundaries = [
      "Role: " + role + ". Authority: " + authority + ".",
      "Check saved answers and the brief first. For reversible internal draft choices delegated to your role (including proposed dates, wording or layout), decide, explain your reasoning in the draft and continue. Do not poll the board for preferences.",
      "Respect explicit human decision requests. Never infer permission to publish, contact people, spend, disclose data or make commitments. Preserve approvals. If authority is unclear, save progress and ask through a durable Paperclip question.",
    ].join("\n");
    const roleOnly = source === "start" && config.mode === "enforced"
      ? { prompt: boundaries, managerId: undefined } : null;
    if (!internal) return roleOnly;
    const [worker] = await db.select({manager:agents.reportsTo}).from(agents).where(and(eq(agents.id,scope.agentId),eq(agents.companyId,scope.companyId)));
    if (!worker) return null;
    const managerId = worker.manager ?? configuredManager;
    const manager = managerId && managerId !== scope.agentId ? config.roles[managerId]?.[0] : undefined;
    // Classify actual requests only. A routine assignment is not a question.
    const question = request?.question ?? current.brief.match(/(?:^|\n)Decision needed: *([^\n]+)/i)?.[1];
    const input: DecisionInput = {
      role, authority, manager, project: config.name, task: current.title, brief: current.brief,
      parent: parent ? parent.title + "\n" + (parent.brief ?? "") : undefined,
      decisions: config.decisions,
      question: question ?? "",
      options: request?.options, recommendation: request?.recommendation,
    };
    const context = decisionContext(input);
    if (question && (!context || redactSensitiveText(context) !== context)) return roleOnly;
    const start = Date.now();
    // Static role guidance remains independent of optional inference.
    const mode = question ? (await localModes(db, scope.companyId)).localAdviceMode : "disabled";
    const verdict = question && mode !== "disabled" ? await consultDecisionModel(input) : null;
    const hint = guidance(input,verdict,mode === "enforced" ? config.mode : "shadow");
    const active = config.mode === "enforced";
    console.info(JSON.stringify({event:"org-decision",source,mode:config.mode,issueId:scope.issueId,runId:scope.runId,
      adviceMode: mode, classified: verdict !== null, bytes:context ? Buffer.byteLength(context) : 0,ms:Date.now()-start,verdict,active,hint:!!hint && active && source==="start"}));
    if (!active) return null;
    const reports = Object.entries(config.roles).filter(([,r])=>r[2]===scope.agentId).map(([id,r])=>r[0]+"="+id);
    const prompt = [
      boundaries,
      reports.length ? "Delegate requested roles to these agent IDs, never yourself: " + reports.join(", ") : null,
      manager ? "Direct manager for consultation: " + manager + "." : null,
      hint,
      "Check saved answers first. Only decide reversible choices in scope. For competing instructions use request_human_input with interactionKind=questions, title='Manager consultation', continuationPolicy=wake_assignee, one questionSet question with options and recommendation. No approvals via manager consultation. Check the saved addressee before reporting the blocker.",
      "For required human decisions use a durable Paperclip question or approval, never a temporary provider prompt. Save progress, continue independent work, then report a real blocker citing interaction:<id>. Resume on answer. Never bypass approvals.",
      "Use the write_document tool on this task. For creation use JSON null for baseRevisionId, never the string None. For edits read the current revision first. Verify a saved document before claiming success and link it in the completion comment. Never print tool markup or substitute local files.",
    ].filter(Boolean).join("\n");
    return { prompt, managerId: manager && verdict==="MANAGER" && hint ? managerId : undefined };
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") console.warn("org-decision unavailable");
    return null;
  }
}
