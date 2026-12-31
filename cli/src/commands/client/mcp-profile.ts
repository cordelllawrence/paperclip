import type { Command } from "commander";
import { readFile } from "node:fs/promises";
import { addCommonClientOptions, apiPath, handleCommandError, printOutput, resolveCommandContext, type BaseClientOptions } from "./common.js";
import type { PaperclipApiClient } from "../../client/http.js";

type Profile = { version: 1; name: string; agents: string[] };
type Agent = { id: string; name: string; status: string };
type Connection = { companyId: string; id: string; name: string; transport: string; enabled: boolean; authKind: string };
type Client = Pick<PaperclipApiClient, "get" | "post" | "put">;
type Options = BaseClientOptions & { exportConnection?: string; stage?: string; verify?: string; template?: string; connection?: string };

function validate(profile: Profile) {
  if (profile?.version !== 1 || Object.keys(profile).sort().join(",") !== "agents,name,version" ||
      typeof profile.name !== "string" || !profile.name.trim() || !Array.isArray(profile.agents) ||
      !profile.agents.length || profile.agents.some(name => typeof name !== "string" || !name.trim()) ||
      new Set(profile.agents).size !== profile.agents.length) throw new Error("Invalid MCP assignment profile");
}

export async function mcpProfile(api: Client, companyId: string, options: Options) {
  const { exportConnection, stage, verify, template, connection } = options;
  if ([exportConnection, stage, verify].filter(Boolean).length !== 1 ||
      Boolean(stage) !== Boolean(template) || Boolean(verify) !== Boolean(connection)) {
    throw new Error("Choose --export-connection, --stage with --template, or --verify with --connection");
  }
  const base = apiPath`/api/companies/${companyId}`;
  const roster = await api.get<Agent[]>(base + "/agents");
  if (!roster?.length) throw new Error("No destination roster");
  const agents = roster.filter(a => a.status !== "terminated");
  const resolve = (name: string) => {
    const matches = agents.filter(a => a.name === name);
    if (matches.length !== 1) throw new Error("Missing or ambiguous agent name");
    return matches[0]!;
  };
  async function inspect(id: string) {
    const path = apiPath`/api/tool-connections/${id}`;
    const c = await api.get<Connection>(path);
    if (!c || c.companyId !== companyId || c.transport !== "local_stdio" || c.authKind !== "none") {
      throw new Error("Expected an unauthenticated stdio connection in this company");
    }
    const data = await api.get<{ installs: { targetType: string; targetId: string }[] }>(path + "/installs");
    const names = data?.installs.map(i => {
      const agent = agents.find(a => a.id === i.targetId);
      if (i.targetType !== "agent" || !agent || resolve(agent.name).id !== agent.id) {
        throw new Error("Only direct installs for active roster members can be moved");
      }
      return agent.name;
    }).sort() ?? [];
    const profile: Profile = { version: 1, name: c.name, agents: names };
    validate(profile);
    return { profile, enabled: c.enabled };
  }
  if (exportConnection) return (await inspect(exportConnection)).profile;
  const profile: Profile = JSON.parse(await readFile((stage || verify)!, "utf8"));
  validate(profile);
  const installs = profile.agents.map(name => ({ targetType: "agent", targetId: resolve(name).id }));
  if (stage) {
    const templates = await api.get<{ templates: { templateId: string }[] }>(base + "/tools/stdio-templates");
    if (!templates?.templates.some(t => t.templateId === template)) throw new Error("Approve the local template first");
    const created = await api.post<Connection>(base + "/tools/connections", {
      name: profile.name, applicationName: profile.name, transport: "local_stdio",
      enabled: false, status: "active", config: { templateId: template },
    });
    if (!created?.id || created.enabled !== false || created.companyId !== companyId) throw new Error("Unable to stage disabled connection");
    try {
      await api.put(apiPath`/api/tool-connections/${created.id}/installs`, { installs });
    } catch {
      throw new Error(`Install failed. Review disabled connection ${created.id} before retrying.`);
    }
    return { connectionId: created.id, enabled: false, assigned: installs.length };
  }
  const actual = await inspect(connection!);
  if (actual.profile.name !== profile.name || JSON.stringify(actual.profile.agents) !== JSON.stringify([...profile.agents].sort())) {
    throw new Error("MCP assignment drift");
  }
  if (!actual.enabled) throw new Error("Connection disabled. Review settings and refresh its catalog before verification.");
  for (const agent of agents) {
    const result = await api.get<{ access: { toolCount: number; allowedCount: number; offCount: number } }>(
      apiPath`/api/tool-connections/${connection}/test-agents/${agent.id}/access`,
    );
    const summary = result?.access;
    if (!summary?.toolCount || (profile.agents.includes(agent.name)
      ? summary.allowedCount !== summary.toolCount : summary.offCount !== summary.toolCount)) {
      throw new Error("Effective MCP access differs from the direct assignment profile");
    }
  }
  return { verified: true, checked: agents.length, assigned: installs.length };
}

export function registerMcpProfile(company: Command) {
  addCommonClientOptions(company.command("mcp-profile <companyId>")
    .description("Move direct agent assignments for a credential-free stdio connection")
    .option("--export-connection <id>", "Print portable assignment JSON")
    .option("--stage <file>", "Create a new disabled connection from assignment JSON")
    .option("--template <id>", "Approved destination template for staging")
    .option("--verify <file>", "Check assignments and effective access after activation")
    .option("--connection <id>", "Destination connection for verification")
    .action(async (id: string, opts: Options) => {
      try {
        const { api } = resolveCommandContext(opts);
        printOutput(await mcpProfile(api, id, opts), { json: true });
      } catch (error) { handleCommandError(error); }
    }), { includeCompany: false });
}
