import { chatObjective } from "./chat-routing.js";

// Only the provider request is shortened. OpenCode retains the complete session
// for the next turn. Keep every system/developer message and offer no actions.
const greeting = /^(?:hi|hey|hello|good (?:morning|afternoon|evening))(?:[,! ]+how are you)?[!?. ]*$/i;

// Replace only completed greeting turns, never the active user request or
// a greeting with tool calls. Do not change the persisted OpenCode session.
export function compactGreetingHistory(messages: unknown): boolean {
  if (!Array.isArray(messages)) return false;
  let changed = false;
  let laterUser = false;
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (message?.role !== "user") continue;
    if (laterUser && messages[i + 1]?.role === "assistant" && !messages[i + 1].tool_calls?.length) {
      const text = chatObjective([message]);
      if (text && greeting.test(text)) {
        messages[i] = { ...message, content: text };
        changed = true;
      }
    }
    laterUser = true;
  }
  return changed;
}

const roleQuestion = /^(?:(?:hello(?: there)?|hi|hey)[,.! ]+)?(?:what (?:do you do|is your role|(?:type|kind) of work do you do)|(?:can you )?tell me about (?:your role|the (?:type|kind) of work (?:that )?you do))[?.! ]*$/i;

export function stableLocations(messages: unknown[]) {
  return messages.map((m: any) => m?.role === "system" && typeof m.content === "string"
    ? { ...m, content: m.content.replace(/(<location>\/paperclip\/instances\/[^<>\n]+\/homes\/home-)[\w-]{6}(?=\/)/g, "$1SESSION") }
    : m);
}

export function narrowLocalGreeting(enabled: boolean, payload: Record<string, unknown>): boolean {
  if (!enabled || payload.tool_choice !== "auto" ||
      !Array.isArray(payload.tools) || !Array.isArray(payload.messages)) return false;
  const request = chatObjective(payload.messages);
  if (!request || !(greeting.test(request) || roleQuestion.test(request))) return false;
  const e = JSON.parse(payload.messages.at(-1).content);
  if (e.planningContext || (e.task.workMode && e.task.workMode !== "standard") ||
      /Current pending confirmation cards|Required quality outputs:|Onboarding conversation:/.test(e.task.prompt ?? "")) return false;
  const instructions = payload.messages.filter(m => m?.role === "system" || m?.role === "developer");
  if (!instructions.length) return false;
  payload.messages = [...stableLocations(instructions), { role: "user", content: request }];
  delete payload.tools;
  delete payload.tool_choice;
  return true;
}
