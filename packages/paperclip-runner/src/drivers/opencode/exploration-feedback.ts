import { capabilityHint } from "./assigned-capabilities.js";

// OpenCode built-ins do not cross the Paperclip MCP bridge. Inspect only
// paired results in the current turn, before compacting provider history.
export function narrowUnproductiveLookups(payload: Record<string, unknown>): boolean {
  if (!Array.isArray(payload.messages) || !Array.isArray(payload.tools)
    || (payload.tool_choice != null && payload.tool_choice !== "auto")) return false;
  const calls = new Map<string, string>();
  let redirects = 0, misses = 0;
  for (const m of payload.messages) {
    if (m?.role === "user") {
      calls.clear();
      redirects = misses = 0;
    }
    if (m?.role === "assistant" && Array.isArray(m.tool_calls)) {
      for (const c of m.tool_calls) if (typeof c?.id === "string") calls.set(c.id, c.function?.name);
    }
    if (m?.role !== "tool" || typeof m.content !== "string") continue;
    const name = calls.get(m.tool_call_id);
    calls.delete(m.tool_call_id);
    const output = m.content.trim();
    if (name === "webfetch") redirects = output.length < 2048 &&
      /not redirected within a few seconds/i.test(output) && /please click/i.test(output) ? redirects + 1 : 0;
    if (name === "glob") misses = /^no files (found|matched)\.?$/i.test(output) ? misses + 1 : 0;
  }
  const hidden = new Set<string>();
  if (redirects >= 3) hidden.add("webfetch");
  if (misses >= 3) hidden.add("glob");
  const remaining = payload.tools.filter(t => !hidden.has(t?.function?.name));
  if (!remaining.length || remaining.length === payload.tools.length) return false;
  payload.tools = remaining;
  payload.messages.unshift({ role: "system", content:
    "Repeated lookups yielded only redirects or empty matches. Stop retrying those lookups. " +
    "Use the supplied brief for reversible choices. Omit unsupported claims. " +
    "Use an available search tool only if evidence is required. Ask only for indispensable input or authorization." });
  return true;
}

// Inspect the final provider catalog, after routing, so instructions never
// advertise a tool removed by a task restriction or compact profile.
export function guideAssignedTools(payload: Record<string, unknown>): boolean {
  if (!Array.isArray(payload.tools) || (payload.tool_choice != null && payload.tool_choice !== "auto")) return false;
  const target = payload.tools.find(t => t?.function?.name === "paperclip_block")?.function;
  if (!target || typeof target.description !== "string") return false;
  const names: string[] = [];
  for (const tool of payload.tools) {
    const name = tool?.function?.name;
    if (typeof name !== "string") continue;
    if (name.startsWith("paperclip_app_")) names.push(name.slice("paperclip_".length));
    if (name === "paperclip_search_assigned_tools") names.push(name);
  }
  const hint = capabilityHint(names);
  if (!hint || target.description.includes(hint)) return false;
  target.description = hint + " " + target.description;
  return true;
}
