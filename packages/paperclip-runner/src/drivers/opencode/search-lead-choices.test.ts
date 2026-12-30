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
