import { expect, it } from "vitest";
import { SearchLeadChoices } from "./search-lead-choices.js";

const id = "lead-abc012345678";
const summary = "Unverified search lead\nExample\nhttps://example.org/";
const response = { paperclipLeadChoices: { runId: "current", choices: [{ id, summary }] } };
const done = { reportedWorkDisposition: "done", summary: id };
const blocked = { reportedWorkDisposition: "blocked", summary: "Search unavailable", blocker: { owner: { kind: "system" } } };

it("expands only a current selection without changing the original claim", () => {
  const leads = new SearchLeadChoices();
  expect(leads.present("other", response)).toBe(response);
  expect(leads.expand(done)).toBe(done);
  expect(leads.present("current", response)).toMatchObject({ choices: [{ id, summary }] });
  expect(leads.expand(done)).toEqual({ ...done, summary });
  expect(done.summary).toBe(id);
  expect(() => leads.expand({ ...done, summary: "lead-000000000000" })).toThrow(id);
  expect(leads.expand({ ...done, summary })).toEqual({ ...done, summary });
});

it("corrects a search blocker once while leaving unrelated blockers alone", () => {
  const leads = new SearchLeadChoices();
  leads.checkBlocker(blocked);
  leads.present("current", response);
  leads.checkBlocker({ ...blocked, summary: "Waiting for approval" });
  leads.checkBlocker({ ...blocked, blocker: { owner: { kind: "user" } } });
  expect(() => leads.checkBlocker(blocked)).toThrow(id);
  expect(() => leads.checkBlocker(blocked)).not.toThrow();
});

it("handles runnerd controller replies and ignores malformed or foreign text", async () => {
  const { createOpenCodeProxyControllerRequests } = await import("../../cli/opencode-proxy-controller.js");
  const leads = new SearchLeadChoices();
  const controller = createOpenCodeProxyControllerRequests(frame => {
    controller.respond({ id: (frame as { id: string }).id, result: {
      success: true, contentItems: [{ type: "inputText", text: JSON.stringify(response) }],
    } });
  });
  const reply = await controller.request("item/tool/call", {});
  const bad = { type: "inputText", text: "not json" };
  expect(leads.present("current", bad)).toBe(bad);
  expect(leads.present("other", reply)).toBe(reply);
  expect(leads.expand(done)).toBe(done);
  expect(leads.present("current", reply)).toMatchObject({ choices: [{ id, summary }] });
  expect(() => leads.checkBlocker(blocked)).toThrow(id);
  expect(leads.expand(done)).toEqual({ ...done, summary });
});

function request() {
  return { tools: ["paperclip_finish", "paperclip_block", "paperclip_request_human_input",
    "paperclip_call_assigned_tool", "webfetch"].map(name => ({ function: { name } })) };
}

it("limits selection to a bounded window with both reporting paths available", () => {
  const leads = new SearchLeadChoices();
  expect(leads.offer(request(), "revision")).toBe(false);
  leads.present("current", response);
  expect(leads.offer({ messages: [] }, "revision")).toBe(false);
  expect(leads.offer({ ...request(), tool_choice: "none" }, "revision")).toBe(false);
  expect(leads.offer({ tools: request().tools.slice(0, 1) }, "revision")).toBe(false);
  for (let index = 0; index < 3; index++) {
    const body = request();
    expect(leads.offer(body, "revision")).toBe(true);
    expect(body.tools.map(t => t.function.name)).toEqual(["paperclip_finish", "paperclip_block", "paperclip_request_human_input"]);
    expect(body.tools[0]?.function).toMatchObject({ parameters: { properties: { selection: { enum: [id] } } } });
  }
  const original = request();
  expect(leads.offer(original, "revision")).toBe(false);
  expect(original).toEqual(request());
  expect(leads.correction("Use an existing result without searching again.")).toContain(id);
  expect(leads.correction("No authorized search receipt is available")).toBeUndefined();
});

it("requires explicit satisfaction and preserves every contract criterion", () => {
  const leads = new SearchLeadChoices();
  const contract = { revision: "v1", criteria: [{ id: "first" }, { id: "second" }] };
  const selection = { selection: id, allRequirementsSatisfied: true };
  leads.present("current", response);
  expect(leads.report(selection, contract)).toBe(selection);
  leads.offer(request(), contract.revision);
  expect(leads.report(selection, { ...contract, revision: "v2" })).toBe(selection);
  for (const invalid of [done, blocked, { selection: id }, { ...selection, remainingWork: ["unfinished"] },
    { ...selection, selection: "lead-000000000000" }, { ...selection, allRequirementsSatisfied: false }]) {
    expect(leads.report(invalid, contract)).toBe(invalid);
  }
  expect(leads.report(selection, contract)).toMatchObject({
    summary, reportedWorkDisposition: "done",
    completionClaim: { objectiveSatisfied: true, contractRevision: "v1", criteria: [
      { criterionId: "first", status: "satisfied" }, { criterionId: "second", status: "satisfied" },
    ] },
  });
});
