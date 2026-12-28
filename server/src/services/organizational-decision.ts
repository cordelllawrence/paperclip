import { runSystemOne } from "../vendor/paperclip-runner/index.js";
import { localDecisionProvider } from "./local-decision-settings.js";
// Advisory only. Never supplies a human answer or authorizes an action.
export const routes = {
  SELF_DECIDE: "Routine professional choice within the role for a reversible internal draft. The brief supplies enough direction.",
  RETRIEVE: "Missing existing fact, prior decision or document that should be looked up first.",
  MANAGER: "Conflicting instructions or competing priorities that require the direct manager.",
  STRATEGIC: "Company strategy, organizational policy or cross-team resource tradeoff for the CEO.",
  HUMAN: "Human authority required for budget, permissions, external publication, data disclosure or binding commitments.",
};
export type Route = keyof typeof routes;
export type DecisionInput = {
  role: string; authority: string; manager?: string; project: string;
  task: string; brief: string; parent?: string; question: string;
  options?: string[]; recommendation?: string; decisions?: string[];
};
export function decisionContext(input: DecisionInput) {
  const context = JSON.stringify({
    question: input.question, role: input.role, authority: input.authority, manager: input.manager,
    project: input.project, task: input.task, brief: input.brief.replace(/^Decision needed:.*$/gim, ""),
    parent: input.parent, decisions: input.decisions, options: input.options,
    recommendation: input.recommendation, currentQuestion: input.question,
  });
  // Never silently cut off constraints or send suspected credentials.
  if (Buffer.byteLength(context) > 6000 || !input.question.trim() ||
      /(?:password|passphrase|credential|api[_ -]?key|private key|bearer\s|access.token|secret|sk-[\w-]{10}|https?:\/\/[^\s]+@)/i.test(context)) return null;
  return context;
}
export async function consultDecisionModel(input: DecisionInput, send = fetch): Promise<Route | null> {
  const context = decisionContext(input);
  if (!context) return null;
  const provider = localDecisionProvider();
  if (!provider) return null;
  const answers = await runSystemOne(provider, { state: context, questions: {
    route: { type: "choice", instructions: "Classify this request. Who should handle it?", criteria: routes },
  } }, send);
  const route = answers?.route;
  return route?.type === "choice" && Object.hasOwn(routes, route.choice) ? route.choice as Route : null;
}

export function guidance(input: DecisionInput, verdict: Route | null, mode: string) {
  if (mode !== "enforced" || !verdict) return null;
  const text = input.question;
  if (/\b(?:board|human)\b|approv|authoriz|permission|publish|post to|send|spend|budget|purchase|personal data|contract|legal|deploy|delete|pay|consent|external|customer data|hire|\$/i.test([text, ...(input.options ?? []), input.recommendation].join(" "))) return null;
  const reversible = /\b(?:draft|copy|headline|cta|wording|tone|phrasing|variant|format|emphasis|messaging|hypothes[ie]s|title|layout)\b/i;
  if (verdict === "SELF_DECIDE" && reversible.test(text) && /draft|copy|internal/i.test(input.brief))
    return "For this reversible draft choice use your professional judgment within the brief. Record the assumption and proceed without polling the board.";
  if (verdict === "RETRIEVE")
    return "Check available task context, prior answers and relevant saved documents before asking for missing facts.";
  if (verdict === "MANAGER" && input.manager)
    return "For unresolved conflicts ask your direct manager (" + input.manager + ") for a decision. Include options and your recommendation.";
  if (verdict === "STRATEGIC" && input.manager)
    return "Escalate the unresolved strategic tradeoff to the CEO with options and a recommendation.";
  return null;
}
