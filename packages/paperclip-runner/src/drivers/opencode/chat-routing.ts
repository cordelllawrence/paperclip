import { configuredEnvironment } from "../../configured-environment.js";
import { runSystemOne } from "../../systemone.js";
import { redactOutputCustodyText } from "./output-custody.js";

const choices = {
  CHAT: "Social exchange or general question answerable from the message alone, no tools or company facts",
  LOOKUP: "Read current company facts, tasks, documents, or status without changing anything",
  WORK: "Create a deliverable, assign, send, change, approve, use prior context, or ambiguous",
};
const prefix = "Address this request in the current authorized conversation response: ";

export function chatObjective(messages: unknown): string | null {
  if (!Array.isArray(messages)) return null;
  const last = messages.at(-1);
  if (last?.role !== "user" || typeof last.content !== "string") return null;
  try {
    const e = JSON.parse(last.content);
    const c = e?.completionContract?.criteria;
    if (e?.schema !== "paperclip.native-model-envelope.v3" || typeof e.task?.title !== "string" ||
        !e.task.title.startsWith("Chat with ") || !Array.isArray(c) || c.length !== 1 ||
        c[0]?.id !== "objective" || typeof c[0].requirement !== "string" ||
        !c[0].requirement.startsWith(prefix) || !Array.isArray(e.requestedSkills) || e.requestedSkills.length ||
        !Array.isArray(e.interactionResponses) || e.interactionResponses.length) return null;
    const text = c[0].requirement.slice(prefix.length).trim();
    return text.length && text.length <= 1500 ? text : null;
  } catch { return null; }
}

export async function shadowVerdict(text: string, send = fetch, timeout = 4000, provider?: { url: string; model: string }) {
  if (/^(?:respond to the current conversation context|resume(?: the current workflow)?|yes|no|ok(?:ay)?|sure|approved?|go ahead|do it|continue|proceed)[.!? ]*$/i.test(text))
    return { verdict: "WORK", reason: "context" };
  const answers = provider && await runSystemOne({ ...provider, timeoutMs: timeout }, {
    state: text, questions: { route: { type: "choice", criteria: choices,
      instructions: "Which capabilities does an agent need for this request? If uncertain select WORK." } },
  }, send);
  const route = answers?.route;
  if (route?.type === "choice") return { verdict: route.choice, reason: "local" };
  return { verdict: "WORK", reason: "unavailable" };
}

const lookup = new Set([
  "get_identity", "get_task", "get_task_context", "get_task_history", "search_tasks",
  "list_agents", "list_projects", "list_task_documents", "read_task_document",
  "read_tool_result", "send_chat_message", "block", "finish",
].map(name => "paperclip_" + name));
type Config = { mode: "disabled" | "shadow" | "enforced"; timeout_ms: number; provider?: { url: string; model: string } };
const disabled: Config = { mode: "disabled", timeout_ms: 4000 };

export async function routingConfig(environment: NodeJS.ProcessEnv = {}): Promise<Config> {
  try {
    const raw = configuredEnvironment(environment).PAPERCLIP_LOCAL_CHAT_POLICY;
    if (!raw) return disabled;
    const c = JSON.parse(raw);
    if (["shadow", "enforced"].includes(c.mode) && typeof c.url === "string" && typeof c.model === "string"
      && Number.isInteger(c.timeout_ms) && c.timeout_ms >= 200 && c.timeout_ms <= 5000)
      return { mode: c.mode, timeout_ms: c.timeout_ms, provider: { url: c.url, model: c.model } };
  } catch { /* No valid policy. Keep the ordinary catalog. */ }
  return disabled;
}

// Only explicit, standalone reads of a specific ticket qualify. Classification alone
// cannot remove tools for a mixed request or a continuation.
export function lookupCandidate(text: string) {
  return /^(?:(?:what(?:'s| is) the (?:current )?status of|show|list documents (?:on|for)) [a-z]{2,12}-\d{1,10}|read (?:the )?document [\w-]+ (?:on|from) [a-z]{2,12}-\d{1,10})[?.!]?$/i.test(text);
}

export function lookupCatalog(tools: unknown, messages?: unknown) {
  if (!Array.isArray(tools)) return null;
  const selected = tools.filter(t => lookup.has(t?.function?.name));
  if (selected.length !== lookup.size || new Set(selected.map(t => t.function.name)).size !== lookup.size) return null;
  const lastUser = Array.isArray(messages) ? messages.findLast(m => m?.role === "user") : null;
  const objective = chatObjective([lastUser]);
  const ticket = objective && /^(?:what's|what is) the (?:current )?status of ([a-z]{2,12}-[1-9]\d{0,9})[?.!]?$/i.exec(objective)?.[1];
  if (!ticket) return selected;
  // Clarify the target without rewriting calls or granting any additional access.
  return selected.map(tool => {
    const fn = tool.function;
    if (fn.name !== "paperclip_get_task" || !fn.parameters?.properties?.identifier || typeof fn.description !== "string") return tool;
    const args = JSON.stringify({ identifier: ticket.toUpperCase() });
    return { ...tool, function: { ...fn, description:
      `For this status request call paperclip_get_task with ${args}. The chat UUID identifies another record. ${fn.description}` } };
  });
}

export function createRouter(config = routingConfig, classify = shadowVerdict) {
  let current: { key: string; decision: Promise<boolean> } | undefined;
  return async (messages: unknown, secrets: readonly string[], greeting: boolean) => {
    if (!Array.isArray(messages)) return false;
    const index = messages.findLastIndex(m => m?.role === "user");
    const message = messages[index];
    const text = chatObjective([message]);
    if (!text || redactOutputCustodyText(text, secrets) !== text) return false;
    const key = index + ":" + message.content;
    const c = await config();
    if (c.mode === "disabled") return false;
    if (current?.key !== key) {
      if (index !== messages.length - 1) return false;
      const decision = classify(text, fetch, c.timeout_ms, c.provider).then(result => {
        const eligible = result.verdict === "LOOKUP" && lookupCandidate(text);
        return c.mode === "enforced" && eligible;
      }).catch(() => false);
      current = { key, decision };
    }
    return c.mode === "enforced" && !greeting && lookupCandidate(text) ? current.decision : false;
  };
}

// On a routed lookup only, omit the old copy of an identical, contiguous
// Paperclip guidance block. Never rewrite the current turn or stored session.
function guidance(message: unknown) {
  if (!chatObjective([message])) return null;
  const envelope = JSON.parse((message as { content: string }).content);
  const { identifier, prompt } = envelope.task;
  if (typeof identifier !== "string" || !identifier || typeof prompt !== "string") return null;
  const parts = prompt.split("\n\n");
  const start = parts.findIndex((s: string) => s.startsWith("Task question guidance:\n"));
  const end = parts.findIndex((s: string) => s.startsWith("Areas and responsibilities:\n"));
  if (start < 0 || end <= start || !parts.slice(start, end).some((s: string) => s.startsWith("Chat mode directive:\n"))) return null;
  return { envelope, identifier, start, end, parts, block: parts.slice(start, end + 1).join("\n\n") };
}

export function compactLookupHistory(messages: unknown): number {
  if (!Array.isArray(messages)) return 0;
  const last = messages.findLastIndex(m => m?.role === "user");
  const current = guidance(messages[last]);
  if (!current) return 0;
  let removed = 0;
  for (let i = 0; i < last; i++) {
    const prior = guidance(messages[i]);
    if (!prior || prior.identifier !== current.identifier || prior.block !== current.block) continue;
    prior.parts.splice(prior.start, prior.end - prior.start + 1, "[Repeated Paperclip guidance appears in the latest request.]");
    prior.envelope.task.prompt = prior.parts.join("\n\n");
    messages[i] = { ...messages[i], content: JSON.stringify(prior.envelope) };
    removed++;
  }
  return removed;
}
