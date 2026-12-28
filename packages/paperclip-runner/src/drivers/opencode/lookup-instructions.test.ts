import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { selectLookupHistory, shortenLookupInstructions } from "./lookup-instructions.js";

const source = readFileSync(new URL("../../../../../server/src/services/agent-conversations.ts", import.meta.url), "utf8");
function directive(name: string): string {
  if (name === "AGENT_CHAT_DIRECTIVE") {
    return directive("AGENT_CHAT_DIRECTIVE_REFERENCE") + directive("AGENT_CHAT_DIRECTIVE_TAIL");
  }
  return source.split("const " + name + " = `")[1]!.split("`;")[0]!.replaceAll("/<prefix>/", "/DEMO/");
}
const prompt = "Task context\n\nChat mode directive:\n" + directive("AGENT_CHAT_DIRECTIVE") +
  "\nCurrent composer mode: standard.\nTimezone\n\nCoordinator task proposals:\n" +
  directive("COORDINATOR_CHAT_HANDOFF_DIRECTIVE") + "\n\nAreas and responsibilities:\nPreserve me";
function user(text = "Read document storage-check on DEMO-42.", content = prompt) {
  return {role:"user", content:JSON.stringify({schema:"paperclip.native-model-envelope.v3",
    task:{title:"Chat with CEO",workMode:"standard",prompt:content},executionMode:"default",
    completionContract:{criteria:[{id:"objective",requirement:
      "Address this request in the current authorized conversation response: " + text}]},
    requestedSkills:[], interactionResponses:[]})};
}
it("only shortens the active chat directive and preserves the read and its constraints", () => {
  const old = user();
  const messages = [old, user(), {role:"tool",content:"result"}];
  expect(shortenLookupInstructions(messages)).toBe(true);
  expect(messages[0]).toEqual(user());
  expect(messages[2].content).toBe("result");
  const e = JSON.parse(messages[1].content);
  for (const part of ["Task context","credentials belong","private task","For status updates",
    "For task links","When a user answers a pending confirmation","Timezone","Preserve me"])
    expect(e.task.prompt).toContain(part);
  expect(e.task.prompt).not.toContain("Coordinator task proposals:");
  expect(e.task.prompt).not.toContain("Create ordinary assigned tasks");
  expect(e.completionContract).toEqual(JSON.parse(old.content).completionContract);
  expect(shortenLookupInstructions(messages)).toBe(false);
});
it("retains mixed, contextual and modified instructions", () => {
  for (const message of [user("Show DEMO-42 and close it"),user("Yes"),user(undefined,prompt+"Current pending confirmation cards"),
    user(undefined,prompt+"Required quality outputs:"),user(undefined,prompt.replace("Create ordinary","Never create")),
    user(undefined,prompt.replace("standard.","plan.")),user(undefined,prompt.replace("For an exploratory","Modified"))]) {
    const messages = [message];
    expect(shortenLookupInstructions(messages)).toBe(false);
    expect(messages[0]).toBe(message);
  }
});

it("projects one scoped search reference without old answers, retaining the current tool exchange", () => {
  const companyId = "10000000-0000-4000-8000-000000000000";
  const id = "20000000-0000-4000-8000-000000000000";
  const envelope = JSON.parse(user().content);
  envelope.task.identifier = "30000000-0000-4000-8000-000000000000";
  envelope.workspace = {cwd:"/paperclip/instances/default/isolated-workspaces/"+companyId+"/agent"};
  const turn = {role:"user",content:JSON.stringify(envelope)};
  const call = {role:"assistant",tool_calls:[{id:"s",function:{name:"paperclip_search_tasks"}}]};
  const item = {companyId,id,identifier:"DEMO-42",description:"stale answer"};
  const request = (tasks: unknown[]) => [{role:"system",content:"policy"},turn,call,
    {role:"tool",tool_call_id:"s",content:JSON.stringify({text:JSON.stringify({tasks})})},
    {role:"assistant",content:"stale answer"},turn,call,{role:"tool",content:"fresh"}];
  for (const rows of [[],[{...item,companyId:id}],[item,{...item,id:companyId}],[{...item,id:"bad"}]]) {
    const p = request(rows);
    expect(selectLookupHistory(p)).toBe(false);
    expect(p).toHaveLength(8);
  }
  const p = request([item]);
  expect(selectLookupHistory(p)).toBe(true);
  expect(p).toHaveLength(4);
  expect(JSON.stringify(p)).not.toContain("stale answer");
  expect(p[1]).toHaveProperty("content", expect.stringContaining(id));
  expect(p.at(-1)).toHaveProperty("content", "fresh");
});
