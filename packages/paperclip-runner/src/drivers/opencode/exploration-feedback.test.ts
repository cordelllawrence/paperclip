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

it("requires the current discovery and call pair and preserves task and system messages", () => {
  const messages = [{role: "system", content: "Rules"}, {role: "user", content: "work"}];
  const tools = ["paperclip_block", "paperclip_search_assigned_tools"].map(name => ({ function: { name } }));
  const request = { messages, tools };
  expect(guideAssignedTools(request)).toBe(false);
  tools.push({ function: { name: "paperclip_call_assigned_tool" } });
  expect(guideAssignedTools({ ...request, tool_choice: "required" })).toBe(false);
  expect(guideAssignedTools(request)).toBe(true);
  expect(messages[0]!.content).toMatch(/^Rules[\s\S]*paperclip_search_assigned_tools/);
  expect(messages[1]!.content).toBe("work");
  expect(messages[0]!.content).not.toContain("exact ref");
  expect(guideAssignedTools(request)).toBe(false);
});

function reads(outputs: string[], offsets = [1, 1, 1]) {
  const request = fixture("read", outputs);
  request.tools = ["read", "paperclip_read_document", "paperclip_finish"].map(name => ({ function: { name } }));
  request.messages = outputs.flatMap((content, index) => [
    { role: "assistant", tool_calls: [{ id: String(index), function: {
      name: "read", arguments: JSON.stringify({ filePath: "/work/draft", offset: offsets[index] }),
    } }] },
    { role: "tool", tool_call_id: String(index), content },
  ]);
  return request;
}

it.each(["File not found: /work/draft", "<path>/work/draft</path>\nunchanged"])("interrupts repeated reads of %s", output => {
  const request = reads([output, output, output]);
  expect(narrowUnproductiveLookups(request)).toBe(true);
  expect(request.tools.map(t => t.function.name)).toEqual(["paperclip_read_document", "paperclip_finish"]);
  expect(request.messages[0]).toMatchObject({ content: expect.stringContaining("document keys") });
});

it("preserves rereads after progress, changes, pagination and outside document work", () => {
  const same = ["x", "x", "x"];
  const edited = reads(same);
  edited.messages.splice(4, 0, { role: "assistant", tool_calls: [{ id: "edit", function: { name: "edit" } }] },
    { role: "tool", tool_call_id: "edit", content: "saved" });
  const other = reads(same);
  other.tools.splice(1, 1);
  const next = reads(same);
  next.messages.push({ role: "user", content: "check again" });
  for (const request of [edited, other, next, reads(["x", "x", "y"]), reads(same, [1, 2, 3]), reads(["x", "x"])])
    expect(narrowUnproductiveLookups(request)).toBe(false);
});
