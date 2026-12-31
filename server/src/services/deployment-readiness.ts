import { readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { agentHarnessType } from "@paperclipai/shared";

type Agent = {
  id: string; status: string; lifecycleState: string | null; lifecycleError: string | null;
  adapterType: string; adapterConfig: Record<string, unknown>; runtimeConfig: Record<string, unknown>;
  defaultEnvironmentId?: string | null;
};
type Finding = { level: "fail" | "warn"; code: string; message: string; agentId?: string };
function record(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : {};
}
function parse(value: string) {
  try { return record(JSON.parse(value)); } catch { return {}; }
}
function endpoint(value: unknown) {
  if (typeof value !== "string") return null;
  try {
    const url = new URL(value);
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) return null;
    return value.replace(/\/+$/, "");
  } catch { return null; }
}

// Inspect only the server's own conventional file, never a path from an agent.
export async function hostOpenCodeProviders() {
  const path = join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "opencode", "opencode.json");
  try {
    const info = await stat(path);
    if (!info.isFile() || info.size > 2_000_000) return {};
    return record(parse(await readFile(path, "utf8")).provider);
  } catch { return {}; }
}

export function deploymentReadiness(
  roster: Agent[],
  activeBindings: Map<string, string>,
  providers: Record<string, unknown>,
  env: NodeJS.ProcessEnv = process.env,
) {
  const findings: Finding[] = [];
  if (!env.PAPERCLIP_AGENT_JWT_SECRET?.trim() && !env.BETTER_AUTH_SECRET?.trim()) {
    findings.push({ level: "fail", code: "run_signing_missing",
      message: "Provision a persistent agent JWT secret on the server and restart before running tasks." });
  }
  const agents = roster.filter(a => a.status !== "terminated");
  if (!agents.length) findings.push({ level: "fail", code: "empty_roster", message: "Add agents before testing delegation." });
  for (const agent of agents) {
    const report = (code: string, message: string, level: Finding["level"] = "fail") =>
      findings.push({ agentId: agent.id, level, code, message });
    if (agent.lifecycleError || agent.status === "error") {
      report("verification_failed", "Review the agent lifecycle error and retry verification in Configuration.");
    } else if (agent.lifecycleState !== "ready" || !["idle", "running"].includes(agent.status)) {
      report("agent_inactive", "Check lifecycle and pause state before assigning work.", "warn");
    }
    const binding = record(agent.runtimeConfig.aiConnection);
    if (binding.mode === "delegated" || binding.grantId || binding.connectionId) {
      if (typeof binding.grantId !== "string" || typeof binding.connectionId !== "string" ||
          activeBindings.get(binding.grantId) !== binding.connectionId) {
        report("connection_unavailable", "Select a healthy destination AI connection with an active grant.");
      }
      continue;
    }
    if (binding.mode) {
      report("dynamic_binding", "Verify routing with the intended responsible user.", "warn");
      continue;
    }
    const config = agent.adapterConfig;
    if (agentHarnessType(agent.adapterType, config) !== "opencode_local") continue;
    if (agent.defaultEnvironmentId) {
      report("worker_unverified", "Check the selected execution environment separately.", "warn");
      continue;
    }
    const profile = record(config.openCodeModelProfile);
    const local = record(config.env).PAPERCLIP_LOCAL_PROVIDERS;
    const registry = local ?? env.PAPERCLIP_LOCAL_PROVIDERS;
    if (!registry && !profile.baseUrl) {
      report("provider_unverified", "Run the OpenCode model check in the worker environment.", "warn");
      continue;
    }
    const raw = typeof registry === "string" ? registry : record(registry).value;
    if (record(registry).type === "secret_ref") {
      report("registry_private", "Verify the secret-backed registry in the worker environment.", "warn");
      continue;
    }
    const model = typeof config.model === "string" ? config.model : "";
    const split = model.indexOf("/");
    const key = model.slice(0, split);
    const id = model.slice(split + 1);
    const provider = typeof raw === "string" ? record(parse(raw)[key]) : {};
    const url = endpoint(provider.baseUrl);
    if (!url || split < 1 || !id) {
      report("registry_unresolved", "Verify the provider/model ID and local provider registry.", profile.baseUrl ? "fail" : "warn");
      continue;
    }
    if (config.openCodeModelProfile && endpoint(profile.baseUrl) !== url) {
      report("profile_endpoint_mismatch", "Rebind the OpenCode model profile to the destination endpoint.");
    }
    const native = record(providers[key]);
    if (!Object.hasOwn(record(native.models), id)) {
      report("native_model_unverified", "Model absent from the host OpenCode JSON. Verify the native worker configuration.", "warn");
    } else if (endpoint(record(native.options).baseURL) !== url) {
      report("native_endpoint_mismatch", "Compare the host OpenCode provider URL with the runtime registry.", "warn");
    }
  }
  return { scope: "configuration", checked: agents.length,
    failed: findings.filter(f => f.level === "fail").length,
    warned: findings.filter(f => f.level === "warn").length, findings };
}
