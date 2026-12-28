import { acceptedDocumentFeedback, compactAcceptedDocument } from "./accepted-document.js";
import { configuredEnvironment } from "../../configured-environment.js";

export const LOCAL_REASONING_KEY = "PAPERCLIP_OPENCODE_REASONING";
type Effort = "low" | "medium" | "high" | "off";
function isEffort(value: unknown): value is Effort {
  return value === "low" || value === "medium" || value === "high" || value === "off";
}

function initialDelegation(payload: Record<string, unknown>, followup: boolean): boolean {
  if (payload.tool_choice !== "auto" || !Array.isArray(payload.tools)
    || !payload.tools.some(t => t?.function?.name === "paperclip_finish")
    || !Array.isArray(payload.messages)) return false;
  const [system, user, assistant, ...results] = payload.messages;
  if (followup) {
    const calls = assistant?.tool_calls;
    const reads = ["paperclip_get_task", "paperclip_get_task_context", "paperclip_list_agents"];
    if (assistant?.role !== "assistant" || !Array.isArray(calls) || !calls.length || calls.length !== results.length
      || !calls.every(c => c?.id && reads.includes(c.function?.name))
      || !results.every((r, i) => r?.role === "tool" && r.tool_call_id === calls[i].id)) return false;
  } else if (payload.messages.length !== 2) return false;
  if (system?.role !== "system" || user?.role !== "user" || typeof user.content !== "string") return false;
  try {
    const envelope = JSON.parse(user.content);
    if (envelope?.schema !== "paperclip.native-model-envelope.v3" || envelope.executionMode !== "default"
      || envelope.task?.workMode !== "standard" || typeof envelope.task.prompt !== "string") return false;
    const prompt: string = envelope.task.prompt;
    const description = prompt.split("Issue description:\n```text\n")[1]?.split("\n```")[0];
    return /^- reason: issue_assigned$/m.test(prompt.split("## Current request and continuation context")[0]!)
      && !!description && /^(?:please\s+)?delegate\s+/i.test(description.trim())
      && !/\b(?:never|do not|don't) delegate\b/i.test(description);
  } catch { return false; }
}

export type ReasoningSettings = {
  default: Effort;
  delegation?: Effort;
  accepted?: Effort;
  compactAcceptedDocument?: boolean;
};

export function validReasoning(value: unknown): value is ReasoningSettings {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const config = value as Record<string, unknown>;
  return isEffort(config.default)
    && (config.delegation === undefined || isEffort(config.delegation))
    && (config.accepted === undefined || isEffort(config.accepted))
    && (config.compactAcceptedDocument === undefined || typeof config.compactAcceptedDocument === "boolean")
    && Object.keys(config).every(key => ["default", "delegation", "accepted", "compactAcceptedDocument"].includes(key));
}

function legacySettings(environment: NodeJS.ProcessEnv, baseUrl: string, model: string) {
  const raw = configuredEnvironment(environment)[LOCAL_REASONING_KEY];
  if (!raw) return null;
  try {
    const { baseUrl: endpoint, model: name, ...settings } = JSON.parse(raw);
    return endpoint === baseUrl && name === model && validReasoning(settings) ? settings : null;
  } catch { return null; }
}

// Profile settings have already passed endpoint and model matching.
export function localReasoning(environment: NodeJS.ProcessEnv, baseUrl: string, model: string, profile?: ReasoningSettings) {
  const config = profile ?? legacySettings(environment, baseUrl, model);
  if (!config) return null;
  const normal = config.default;
  const initial = config.delegation;
  const final = config.accepted;
  let turn: string | undefined;
  let accepted: string | undefined;
  let requests = 0;
  let orientation = false;
  return {
    begin(id: string) {
      turn = id;
      requests = 0;
      orientation = false;
      accepted = undefined;
    },
    accept(id: string, feedback: string) {
      if (turn === id) accepted = acceptedDocumentFeedback(feedback);
    },
    apply(payload: Record<string, unknown>) {
      if (!turn || payload.model !== model || !Array.isArray(payload.messages)) return false;
      requests++;
      if (["reasoning_effort", "reasoning_budget", "reasoning", "chat_template_kwargs", "thinking", "enable_thinking"]
        .some(key => Object.hasOwn(payload, key))) return false;
      if (accepted && config.compactAcceptedDocument) compactAcceptedDocument(payload, accepted);
      orientation = !accepted && !!initial && (requests === 1 || (requests === 2 && orientation))
        && initialDelegation(payload, requests === 2);
      const effort = accepted ? final ?? normal : orientation ? initial : normal;
      if (effort === "off") payload.chat_template_kwargs = { enable_thinking: false };
      else payload.reasoning_effort = effort;
      return true;
    },
  };
}
