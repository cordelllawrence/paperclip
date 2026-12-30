// The version suffix pins an operation. Never shorten it for dispatch or
// infer authorization from the readable part of a registered name.
const directName = /^app_[a-zA-Z0-9_]+_[a-f0-9]{12}(?:_v[a-f0-9]{12})?$/;
const discovery = "paperclip_search_assigned_tools";
const invoke = "paperclip_call_assigned_tool";
const unavailable = new Set(["environment_unavailable", "tool_unavailable", "external_service_unavailable"]);

export function capabilityHint(names: readonly string[]): string {
  const direct = names.filter(name => directName.test(name)).slice(0, 3);
  const catalog = names.includes(discovery);
  if (!catalog && !direct.length) return "";
  return [
    "For permitted work prefer relevant assigned tools over generic lookups.",
    direct.length ? "Assigned: " + direct.map(name => "paperclip_" + name).join(", ") + "." : "",
    catalog ? 'Discover by capability with paperclip_search_assigned_tools (query: a keyword).' : "",
    "Respect task restrictions and approvals.",
  ].filter(Boolean).join(" ");
}

// Per bridge, like the general exploration budget. No automatic tool calls.
// Only tools already offered to this session participate, never private tools.
export function assignedRecovery(names: readonly string[], limit: number) {
  const hint = capabilityHint(names);
  const direct = new Set(names.filter(name => directName.test(name)));
  const catalog = names.includes(discovery);
  const callable = names.includes(invoke);
  let searches = 0;
  let attempts = 0;
  let correctionId: string | undefined;
  return {
    get hint() { return attempts >= limit ? "" : hint; },
    check(tool: string, args: unknown, id: string): string | null | undefined {
      if (!hint) return;
      // null means allowed under the separate, bounded assignment budget.
      if (catalog && tool === discovery) {
        return ++searches <= limit ? null : "Exploration limit reached. Use the assigned tool results already returned.";
      }
      if (direct.has(tool) || (callable && tool === invoke)) {
        return ++attempts <= limit ? null : "Exploration limit reached. Assigned tool budget exhausted. Use existing evidence or report the remaining gap.";
      }
      if (tool !== "paperclip_block" || attempts || searches || (correctionId !== undefined && correctionId !== id)) return;
      const blocker = (args as { blocker?: { reasonCode?: unknown; owner?: { kind?: unknown } } } | null)?.blocker;
      if (blocker?.owner?.kind === "user" || typeof blocker?.reasonCode !== "string" || !unavailable.has(blocker.reasonCode)) return;
      correctionId = id;
      return "Check the assigned capabilities before reporting unavailability. " + hint +
        " If none apply or use is prohibited, explain the gap and resubmit the blocker. Never perform an action just to test access.";
    },
  };
}
