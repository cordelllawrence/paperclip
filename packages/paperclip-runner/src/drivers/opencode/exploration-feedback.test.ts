import { it, expect } from "vitest";
import { guideAssignedTools, narrowUnproductiveLookups } from "./exploration-feedback.js";

function fixture(name: string, outputs: string[]) {
  const messages: unknown[] = outputs.flatMap((content, id) => [
    { role: "assistant", tool_calls: [{ id: String(id), function: { name } }] },
    { role: "tool", tool_call_id: String(id), content },
  ]);
  return { messages, tools: ["glob", "webfetch", "paperclip_finish"].map(name => ({ function: { name } })) };
}
const redirects = [1,2,3].map(i => "Please click [here](/" + i + ") if you are not redirected within a few seconds.");
it("hides only the repeatedly unproductive built-in", () => {
  for (const [name, outputs] of [["webfetch", redirects], ["glob", Array(3).fill("No files found")]] as const) {
    const request = fixture(name, outputs);
    expect(narrowUnproductiveLookups(request)).toBe(true);
    expect(request.tools.map(t => t.function.name)).toEqual(["glob","webfetch","paperclip_finish"].filter(n => n !== name));
  }
});
it("preserves real pages, new turns, forced choices and unrelated calls", () => {
  const fresh = fixture("webfetch", redirects);
  fresh.messages.push({ role: "user", content: "next" });
  for (const request of [fresh, fixture("webfetch", [...redirects, "useful"]), fixture("read", redirects),
    fixture("webfetch", redirects.slice(1)), { ...fixture("webfetch", redirects), tool_choice: "required" }]) {
    expect(narrowUnproductiveLookups(request)).toBe(false);
  }
});

it("points to only the currently offered assigned tools without changing dispatch", () => {
  const direct = "paperclip_app_docs_extract_text_abcdef123456_v123456abcdef";
  const block = { name: "paperclip_block", description: "Report a blocker." };
  const request = { tools: [{ function: block }] };
  expect(guideAssignedTools(request)).toBe(false);
  for (const name of [direct, "paperclip_search_assigned_tools"]) request.tools.push({ function: { name, description: "" } });
  expect(guideAssignedTools({ ...request, tool_choice: "required" })).toBe(false);
  expect(guideAssignedTools(request)).toBe(true);
  expect(block.description).toContain(direct);
  expect(block.description).toContain("paperclip_search_assigned_tools");
  expect(guideAssignedTools(request)).toBe(false);
  expect(request.tools).toHaveLength(3);
});
