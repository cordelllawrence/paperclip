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
  const names = new Set(payload.tools.map(tool => tool?.function?.name));
  const wrapper = payload.tools.find(tool => tool?.function?.name === "paperclip_call_assigned_tool")?.function;
  const needsRef = Array.isArray(wrapper?.parameters?.required) && wrapper.parameters.required.includes("ref");
  if (!Array.isArray(payload.messages) || !names.has("paperclip_block") ||
      !names.has("paperclip_search_assigned_tools") || !names.has("paperclip_call_assigned_tool")) return false;
  // No dynamic tool names, descriptions or results enter system instructions.
  const guide = "For tasks needing a capability, check currently assigned tools before generic lookups or asking for alternatives. " +
    "Past comments and failed generic lookups do not establish current availability. " +
    'Use the relevant direct app tool or paperclip_search_assigned_tools with {"query":"<keyword>"}, ' +
    "Discovery only lists actions. It does not run them. For an applicable permitted action use the direct tool if offered, " +
    "or paperclip_call_assigned_tool with the returned name" + (needsRef ? ", exact ref" : "") + " and matching arguments. " +
    "Follow task restrictions, data sharing rules and required approvals. Never perform an action just to test access.";
  const first = payload.messages[0];
  if (first?.role === "system" && typeof first.content === "string") {
    if (first.content.includes(guide)) return false;
    payload.messages[0] = { ...first, content: first.content + "\n\n" + guide };
  } else {
    payload.messages.unshift({ role: "system", content: guide });
  }
  return true;
}
