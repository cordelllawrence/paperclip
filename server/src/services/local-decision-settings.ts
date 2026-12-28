import { readFile } from "node:fs/promises";
import { eq } from "drizzle-orm";
import { companyDecisionModels, type Db } from "@paperclipai/db";
import { decisionProviderForConnection, DECISION_MODELS, type AiConnectionMetadata, localDecisionModesSchema, type LocalDecisionModes, type LocalDecisionSettings } from "@paperclipai/shared";

function endpoint(value: string | undefined) {
  if (!value) return null;
  try {
    const url = new URL(value);
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) return null;
    return url.href;
  } catch { return null; }
}

export function localDecisionProvider() {
  const url = endpoint(process.env.PAPERCLIP_DECISION_URL);
  const model = process.env.PAPERCLIP_DECISION_MODEL?.trim();
  const timeoutMs = Number(process.env.PAPERCLIP_DECISION_TIMEOUT_MS ?? "4000");
  return url && model && Number.isInteger(timeoutMs) && timeoutMs >= 200 && timeoutMs <= 5000
    ? { url, model, timeoutMs } : null;
}

export function readAdviceProfile() {
  return readFile(process.env.PAPERCLIP_ORGANIZATIONAL_PROFILE_PATH ?? "/etc/paperclip-routing/decisions.json", "utf8");
}

const disabled: LocalDecisionModes = { localChatMode: "disabled", localAdviceMode: "disabled" };

export async function localModes(db: Db, companyId: string): Promise<LocalDecisionModes> {
  const [row] = await db.select({
    localChatMode: companyDecisionModels.localChatMode,
    localAdviceMode: companyDecisionModels.localAdviceMode,
  }).from(companyDecisionModels).where(eq(companyDecisionModels.companyId, companyId));
  return localDecisionModesSchema.safeParse(row).data ?? disabled;
}

export async function localSettings(companyId: string, modes: LocalDecisionModes): Promise<LocalDecisionSettings> {
  const provider = localDecisionProvider();
  let adviceConfigured = false;
  if (provider) {
    try {
      const profile = JSON.parse(await readAdviceProfile());
      adviceConfigured = profile?.company === companyId && !!profile.project && !!profile.roles
        && ["shadow", "enforced"].includes(profile.mode);
    } catch { /* The optional role profile is unavailable. */ }
  }
  return { ...modes, chatConfigured: !!provider, adviceConfigured,
    localModel: provider?.model ?? null };
}

// Project operator settings only at local chat dispatch. Never trust an
// endpoint from a task, agent, browser, or inherited Runner process.
export async function localChatPolicy(db: Db, companyId: string) {
  const provider = localDecisionProvider();
  if (!provider) return "";
  try {
    const { localChatMode: mode } = await localModes(db, companyId);
    if (mode === "disabled") return "";
    return JSON.stringify({ mode, url: provider.url, model: provider.model, timeout_ms: provider.timeoutMs });
  } catch { return ""; }
}

// A local chat endpoint alone never authorizes SystemOne. Require both
// operator approval of the exact endpoint and the grant's listed model.
export function decisionTarget(metadata: Pick<AiConnectionMetadata, "provider" | "method" | "routing">) {
  const cloud = decisionProviderForConnection(metadata);
  if (cloud) return { provider: cloud, model: DECISION_MODELS[cloud].id, local: null };
  const route = metadata.routing;
  if (metadata.provider !== "openai" || metadata.method !== "api_key" || route?.kind !== "local"
    || route.auth !== "none" || route.protocol !== "chat" || !route.baseUrl) return null;
  const local = localDecisionProvider();
  const base = endpoint(route.baseUrl);
  if (!local || !base || !local.url.endsWith("/v1/systemone")
    || base.replace(/\/+$/, "") + "/systemone" !== local.url
    || !route.models.some(model => model.id === local.model)) return null;
  return { provider: "ollama" as const, model: local.model, local };
}
