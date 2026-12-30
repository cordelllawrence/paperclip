// Lives exactly as long as one native tool authority. No grants, tool arguments,
// references, response bodies or provider error strings are retained here.
type State = "undiscovered" | "discovered_unused" | "unavailable" | "attempt_failed" |
  "restricted" | "succeeded" | "pending";
type Action = { state: State; attempts: number };
type Entry = { name: string; direct?: string };

const unavailable = new Set(["run_tool_unavailable", "tool_not_found", "connection_not_found", "connector_unavailable"]);
const reasons = new Set(["environment_unavailable", "external_service_unavailable", "tool_unavailable"]);
const authorization = /\b(?:approv(?:e|al)|permission|credential|consent|authorize|authorization|sign[- ]?in)\b/i;
const claim = /\b(?:unavailable|inaccessible|unable to (?:access|use|gather|search)|cannot (?:access|use|search)|blocked (?:access|web|search)|(?:tool|service|search|platform) limitations?)\b/i;

export class AssignedCapabilityEvidence {
  readonly #actions = new Map<string, Action>();
  #discovery?: "matches" | "no_match" | "more_pages" | "failed" | "empty_catalog";
  #corrected = false;
  #truncated = false;

  offer(names: string[]) {
    for (const name of names) {
      if (this.#actions.has(name)) continue;
      if (this.#actions.size >= 128) { this.#truncated = true; break; }
      this.#actions.set(name, { state: "undiscovered", attempts: 0 });
    }
  }

  discover(entries: Entry[], more: boolean, initialBrowse: boolean) {
    this.#discovery = entries.length ? "matches" : more ? "more_pages" :
      initialBrowse && !this.#actions.size ? "empty_catalog" : "no_match";
    for (const { name, direct } of entries) {
      const key = direct ?? name;
      const existing = this.#actions.get(key);
      if (existing?.attempts) continue;
      if (!existing && this.#actions.size >= 128) { this.#truncated = true; continue; }
      this.#actions.set(key, { state: "discovered_unused", attempts: 0 });
    }
  }

  discoveryFailed() { this.#discovery = "failed"; }

  start(key: string) {
    const action = this.#actions.get(key);
    if (!action) return;
    const attempt = ++action.attempts;
    action.state = "pending";
    return (outcome: "success" | "restricted" | "error", gatewayCode?: string) => {
      if (action.attempts !== attempt) return;
      action.state = outcome === "success" ? "succeeded" :
        gatewayCode && unavailable.has(gatewayCode) ? "unavailable" :
        outcome === "restricted" ? "restricted" : "attempt_failed";
    };
  }

  snapshot() {
    if (!this.#actions.size && !this.#discovery) return undefined;
    const actions = Array.from(this.#actions, ([name, action]) => ({ name: name.slice(0, 160), ...action }))
      .sort((a, b) => Number(a.state === "undiscovered") - Number(b.state === "undiscovered"));
    return { discovery: this.#discovery ?? "not_checked", actions: actions.slice(0, 16), truncated: this.#truncated || actions.length > 16 };
  }

  // One correction shared between a claim in a question and a terminal
  // blocker. Discovery proves an offered candidate, never relevance or access.
  correction(input: { question: string } | { reasonCode: string; owner: string }) {
    if (this.#corrected) return;
    if ("question" in input ? authorization.test(input.question) || !claim.test(input.question) :
      input.owner === "user" || !reasons.has(input.reasonCode)) return;
    const candidates = [...this.#actions.values()].filter(a => a.state === "discovered_unused");
    if (!candidates.length) return;
    this.#corrected = true;
    return "Assigned tool discovery returned " + candidates.length + " untried candidate(s). Discovery did not execute them. " +
      "Review the returned schemas before claiming access is unavailable. Use a relevant permitted tool for required work, " +
      "or explain why none applies and resubmit. Respect approvals and restrictions. Never perform an action just to test access.";
  }
}
