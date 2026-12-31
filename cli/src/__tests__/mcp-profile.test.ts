import { afterEach, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { mcpProfile } from "../commands/client/mcp-profile.js";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "pc-mcp-"));
  dirs.push(dir);
  const file = join(dir, "assignment.json");
  const profile = { version: 1, name: "Lookup", agents: ["Analyst"] };
  writeFileSync(file, JSON.stringify(profile));
  const agents = [{ id: "new", name: "Analyst" }, { id: "other", name: "Reviewer" }];
  const row = { companyId: "team", transport: "local_stdio", authKind: "none", id: "conn", name: profile.name, enabled: true };
  const get = vi.fn(async (path: string) => {
    if (path.endsWith("/agents")) return agents;
    if (path.endsWith("/stdio-templates")) return { templates: [{ templateId: "trusted" }] };
    if (path.endsWith("/installs")) return { installs: [{ targetType: "agent", targetId: "new" }] };
    if (path.endsWith("/access")) return { access: { toolCount: 1, allowedCount: 1, offCount: 0 } };
    return row;
  });
  const post = vi.fn().mockResolvedValue({ ...row, enabled: false });
  const put = vi.fn();
  const api = { get, post, put } as unknown as Parameters<typeof mcpProfile>[0];
  return { api, agents, row, file, profile, post, put };
}

it("exports only role assignments and stages against destination IDs while disabled", async () => {
  const { api, file, profile, post, put } = fixture();
  expect(await mcpProfile(api, "team", { exportConnection: "conn" })).toEqual(profile);
  await mcpProfile(api, "team", { stage: file, template: "trusted" });
  expect(post).toHaveBeenCalledWith("/api/companies/team/tools/connections", expect.objectContaining({ enabled: false }));
  expect(put).toHaveBeenCalledWith("/api/tool-connections/conn/installs", {
    installs: [{ targetType: "agent", targetId: "new" }],
  });
});

it("rejects ambiguous destinations, unapproved templates and executable profile fields before creating anything", async () => {
  const { api, file, profile, post, agents } = fixture();
  await expect(mcpProfile(api, "team", { stage: file, template: "unknown" })).rejects.toThrow(/Approve/);
  agents.push({ name: "Analyst", id: "duplicate" });
  await expect(mcpProfile(api, "team", { stage: file, template: "trusted" })).rejects.toThrow(/ambiguous/);
  writeFileSync(file, JSON.stringify({ ...profile, command: "invalid" }));
  await expect(mcpProfile(api, "team", { stage: file, template: "trusted" })).rejects.toThrow(/Invalid/);
  expect(post).not.toHaveBeenCalled();
});

it("detects effective access for an unassigned agent and refuses auth connections", async () => {
  const { api, file, row } = fixture();
  await expect(mcpProfile(api, "team", { verify: file, connection: "conn" })).rejects.toThrow(/Effective/);
  row.transport = "runtime_auth";
  await expect(mcpProfile(api, "team", { exportConnection: "conn" })).rejects.toThrow(/stdio/);
});
