import { validReasoning, type ReasoningSettings } from "./local-reasoning.js";
import { configuredEnvironment } from "../../configured-environment.js";
import type { OpenCodeProviderRoute } from "./provider-proxy.js";

type ModelProfile = {
  baseUrl: string;
  model: string;
  alias?: string;
  reasoning?: ReasoningSettings;
  limit?: { context: number; input?: number; output: number };
  compactToolOutput?: boolean;
  compactGreetings?: boolean;
  compactHistory?: boolean;
  compactDocumentTasks?: boolean;
};

// Runner is distributed independently. Recheck the controller projection at
// the point of use, including after a connection or logical model switch.
export function modelProfile(route: OpenCodeProviderRoute | null | undefined, model: string, env: NodeJS.ProcessEnv) {
  if (!route?.configurableReasoning || route.protocol !== "openai_compatible_gateway") return null;
  try {
    const raw = configuredEnvironment(env).PAPERCLIP_OPENCODE_MODEL_PROFILE;
    if (!raw) return null;
    const p: ModelProfile = JSON.parse(raw);
    const allowed = ["baseUrl", "model", "alias", "reasoning", "limit", "compactToolOutput", "compactGreetings", "compactHistory", "compactDocumentTasks"];
    if (Object.keys(p).some(k => !allowed.includes(k)) || p.model !== model || typeof p.baseUrl !== "string"
      || p.baseUrl.replace(/\/+$/, "") !== route.baseUrl.replace(/\/+$/, "")) return null;
    if (p.reasoning !== undefined && !validReasoning(p.reasoning)) return null;
    const url = new URL(p.baseUrl);
    if (!/^https?:$/.test(url.protocol) || url.username || url.password || url.search || url.hash) return null;
    const validName = (v: unknown) => typeof v === "string" && /^[a-zA-Z0-9][a-zA-Z0-9._:/+-]{0,255}$/.test(v);
    if (!validName(p.model) || (p.alias !== undefined && (!route.localRegistry || !validName(p.alias)))) return null;
    for (const value of [p.compactToolOutput, p.compactGreetings, p.compactHistory, p.compactDocumentTasks]) {
      if (value !== undefined && typeof value !== "boolean") return null;
    }
    if (p.limit !== undefined) {
      const { context, output, input } = p.limit;
      if (Object.keys(p.limit).some(k => !["context", "output", "input"].includes(k))
        || !Number.isInteger(context) || context < 1024 || context > 100_000_000
        || !Number.isInteger(output) || output < 256 || output > context
        || (input !== undefined && (!Number.isInteger(input) || input < 1 || input + output > context))) return null;
      // A managed connection can supply stricter limits. Never expand them.
      const configured = Number(env.PAPERCLIP_AI_PROVIDER_CONTEXT_WINDOW);
      const cap = Number(env.PAPERCLIP_AI_PROVIDER_OUTPUT_LIMIT);
      if ((configured >= 1024 && context > configured) || (cap >= 256 && output > cap)) return null;
    }
    return p;
  } catch { return null; }
}
