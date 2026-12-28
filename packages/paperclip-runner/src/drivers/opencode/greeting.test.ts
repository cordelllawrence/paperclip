import { expect, it } from "vitest";
import { compactGreetingHistory, narrowLocalGreeting } from "./greeting.js";


function request(text: string, title = "Chat with CEO") {
  const envelope = { schema: "paperclip.native-model-envelope.v3", task: { title },
    completionContract: { criteria: [{ id: "objective", requirement:
      "Address this request in the current authorized conversation response: " + text }] },
    requestedSkills: [], interactionResponses: [] };
  return { messages: [{ role: "system", content: "policy" }, { role: "user", content: JSON.stringify(envelope) }], tool_choice: "auto",
    tools: ["paperclip_send_chat_message", "paperclip_paperclip_finish", "paperclip_paperclip_block",
      "paperclip_write_task_document", "bash"].map(name => ({ function: { name } })) };
}
it("keeps instructions, omits history and permits no actions for a local greeting", () => {
  const p = request("Hello, how are you?");
  p.messages.splice(1, 0, { role: "assistant", content: "old reply" }, { role: "developer", content: "rules" });
  expect(narrowLocalGreeting(true, p)).toBe(true);
  expect(p).not.toHaveProperty("tools");
  expect(p).not.toHaveProperty("tool_choice");
  expect(p.messages).toEqual([{ role: "system", content: "policy" }, { role: "developer", content: "rules" },
    { role: "user", content: "Hello, how are you?" }]);
  expect(p).not.toHaveProperty("chat_template_kwargs");
});
it("preserves work, unknown formats, disabled settings and tool follow-ups", () => {
  const follow = request("Hi");
  follow.messages.push({ role: "tool", content: "{}" });
  for (const p of [request("Hi! Save my plan"), request("Hello", "Task"), follow,
    { ...request("Hey"), messages: request("Hey").messages.slice(1) }, { ...request("Hello"), tool_choice: "required" }]) {
    const before = structuredClone(p);
    expect(narrowLocalGreeting(true, p)).toBe(false);
    expect(p).toEqual(before);
  }
  expect(narrowLocalGreeting(false, request("Hello"))).toBe(false);
});

import { chatObjective, shadowVerdict } from "./chat-routing.js";
it("stabilizes only tool-free session paths", () => {
  const p = request("Hi");
  p.messages[0].content = "<location>/paperclip/instances/default/runtime/homes/home-AbC123/skill</location>";
  const before = p.messages[0];
  expect(chatObjective(p.messages)).toBe("Hi");
  expect(narrowLocalGreeting(true, p)).toBe(true);
  expect(p.messages[0].content).toContain("home-SESSION/skill");
  expect(before.content).toContain("home-AbC123");
  expect(chatObjective(request("Hi", "Work").messages)).toBeNull();
  expect(chatObjective([...p.messages, { role: "tool" }])).toBeNull();
});
it("guards confirmations and handles outages or unknown labels", async () => {
  const fail = async () => { throw Error("offline"); };
  expect(await shadowVerdict("Yes!", fail)).toEqual({ verdict: "WORK", reason: "context" });
  expect((await shadowVerdict("Hello", fail)).reason).toBe("unavailable");
  for (const verdict of ["CHAT", "LOOKUP", "WORK", "other"]) {
    const decision = await shadowVerdict("Hello", async () => Response.json({ answers: { route: { type: "choice", choice: verdict } } }), 4000, { url: "http://inference.example/v1/systemone", model: "test" });
    expect(decision.verdict).toBe(verdict === "other" ? "WORK" : verdict);
  }
});
it("compacts completed greetings on a later lookup without touching work or tool rounds", () => {
  const hi = request("Hi").messages[1];
  const work = request("Hi, draft a memo").messages[1];
  const lookup = request("What is the status?").messages[1];
  const reply = { role: "assistant", content: "Hello" };
  const call = { role: "assistant", tool_calls: [{ id: "1" }] };
  const messages = [hi, reply, work, reply, hi, call, lookup, reply];
  expect(compactGreetingHistory(messages)).toBe(true);
  expect(messages).toEqual([{ role: "user", content: "Hi" }, reply, work, reply, hi, call, lookup, reply]);
  expect(compactGreetingHistory(messages)).toBe(false);
  expect(compactGreetingHistory([hi, reply])).toBe(false);
});

it("keeps Editorial Assistant identity on an opted-in model while rejecting mixed work", () => {
  for (const question of ["Hello there. Can you tell me about the kind of work that you do?",
    "Hey, tell me about the type of work you do.", "Hi!", "What do you do?"]) {
    const p = request(question,"Chat with Editorial Assistant");
    expect(narrowLocalGreeting(true,p)).toBe(true);
    expect(p.messages[0].content).toBe("policy");
    expect(p.messages[1].content).toBe(question);
    expect(p).not.toHaveProperty("tools");
  }
  for (const q of ["What do you do? Write a post.", "Hello, delegate this", "What did you do?"]) {
    expect(narrowLocalGreeting(true,request(q))).toBe(false);
  }
});
