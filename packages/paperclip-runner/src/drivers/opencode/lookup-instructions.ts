import { createHash } from "node:crypto";
import { chatObjective, lookupCandidate } from "./chat-routing.js";

// Fingerprints of the exact paragraphs of AGENT_CHAT_DIRECTIVE in
// server/src/services/agent-conversations.ts. Company URLs are templated.
// Additions, edits, or reordering retain the original directive until reviewed.
const sections = {
  conversation: "be4c01f342f4b52c8e499eeea2207cfc4149da5099406613b66d354b0559b0e0",
  declinedApproval: "1ed1410ebde6a9bc8a656b1a910aa68e909471ec7eb31a044932bf107abcd8b5",
  defaults: "6e91a42cea2ce51e52c197d0006c225f02b402dc7d616d909cf2c9a1817d9a4b",
  recovery: "0a4b4036e620829ad79f70c6e85a4180ed9f78b25dc058f9933af7c5ae3849ea",
  authority: "4ed7b10278d29d9fe24b117c325539afef81658555f492558093af5907d864ef",
  treeControl: "f1bcaea8d7acdccd43216736fa003d2abc4bca03e1d323d3f07db15070342387",
  planning: "a2390075f4f65e53effe2eef40f33ad9fb23acc087da209583f31c1b2ddda01c",
  instructions: "3ac1a1817d116f1e31ce120f9154c8c33800be7ad5693a5c2d9aa5975d6451cf",
  versions: "2d43b657b4e39a42b28fd92179f59b5da630ed8456ff060da20b04123c0fba4c",
  failedActions: "f7ebdb4e0a2145890aedc05dc2fdc961afcfa9e5fccf603f59b9d4a91f49ea09",
  planApproval: "d591289bc685c7461767a7cea4d466bad37645e4c15eda597ff2fae9ec0a9dd7",
  confirmations: "fd491613f880dcaca5c9a7b2f8e1659a3d633bc591662b9d9931a9b439236028",
  projects: "d82088afd41807a8c05a8bb2a50182128ecb191408ec729975fce100c2fb469b",
  delegation: "ef17813794553b8261e76594f93c5b586512c2c7f85376fb06a8088fa1b6486e",
  dependencies: "31242dc6b0a111dce48d913767e3523311bfe4cde3c4486fb9be8bde4233e3c4",
  handoff: "1e58b361bc77ae2183010c4cd980b1ae936a69c69a6d78981863f96454ba62e7",
  taskLinks: "12797135c1044143852e13dff09ecaa2ca35ac5677e4104e8e3298e7fb6dd44b",
  agentLinks: "7ec8cb36eac6a5b66ba65376422e937d6ed41e346f1a5259313ac44e035c8785",
  agentMessages: "712561ed8407dae6b3e359b99bcd2793c98ccfbe85a7caa9617638bbc5e5b8b8",
  taskLists: "c4331c0cb802ab3c7cc05ceab2b2465ae63c67131e93bff803b4a8bcc14cbdb5",
  replyStyle: "ebfd91e407aa88116862bb7b35ad289599482a0b94aef7365104048d0e618594",
  inbox: "3d549dbb68c4045a5a0c7b5cd4b55308596cb2ae96ba2f68487743be9c9dc654",
  profile: "3ab151e1ece1e9fcbaa425eb8d4f551bb94a5055f0e28f095b36219f1d122481",
  labs: "53400eaee1e72be8e1f627797e824962925a4576721e68b5fef525a90997721a",
  teams: "4198d73f81672639ddfed13e6eeec65c40cb6b4934f96433980e7940e350b586",
  terminal: "43939d0ddfef0e6d57e604ddf01af83d111cf1507b9c961458e519cf6927323f",
  company: "92473705f2fad1506724857477ff283e3c84c22ee7358632615010bb5c2d49a8",
  privacy: "6f5c2530293651d01f0d103c589232c438eb6706893337df2b9c09278a1cf308",
  status: "bf2e01b3821ef2164f3b8de9893edb9b946ac29b4794588d85feb1c6f76f23c0",
  completion: "6a8ffc5110237022301407702f28ac6a5c98c50aa2b408f5dd0522000f9e24b3",
};
const coordinator = "83f22c26a64c49dc734e66e6fe3dbb80afbf1fcc8431f41cea51a75fa1689ce6";

const omit = new Set([
  "defaults", "recovery", "planning", "instructions", "versions",
  "projects", "delegation", "dependencies", "handoff",
  "inbox", "profile", "labs", "teams", "terminal",
]);
const digest = (text: string) => createHash("sha256").update(text).digest("hex");
const start = "\n\nChat mode directive:\n";
const end = "\nCurrent composer mode: standard.";
const proposal = "\n\nCoordinator task proposals:\n";

// Operate only after the router has admitted the complete lookup catalog.
// No changes to system instructions, prior messages or the persisted session.
export function shortenLookupInstructions(messages: unknown): boolean {
  if (!Array.isArray(messages)) return false;
  const index = messages.findLastIndex(m => m?.role === "user");
  const message = messages[index];
  const text = chatObjective([message]);
  if (!text || !lookupCandidate(text)) return false;
  const e = JSON.parse(message.content);
  const prompt = e.task.prompt;
  if (e.task.workMode !== "standard" || e.executionMode !== "default" || e.planningContext ||
      typeof prompt !== "string" || prompt.includes("Current pending confirmation cards") ||
      prompt.includes("Required quality outputs:") || prompt.includes("Onboarding conversation:")) return false;
  const [before, rest, ...extra] = prompt.split(start);
  if (!rest || extra.length) return false;
  const [directive, tail, ...more] = rest.split(end);
  if (!tail || more.length) return false;
  const prefix = /\/([A-Z][A-Z0-9]{1,11})\//.exec(directive)?.[1];
  if (!prefix) return false;
  const fingerprint = (value: string) => digest(value.replaceAll("/" + prefix + "/", "/<prefix>/"));
  const paragraphs = directive.split("\n\n");
  const groups = Object.entries(sections);
  if (groups.length !== paragraphs.length || groups.some(([, hash], i) => fingerprint(paragraphs[i]!) !== hash)) return false;
  const kept = paragraphs.filter((_: string, i: number) => !omit.has(groups[i]![0]));
  let suffix = tail;
  if (tail.includes(proposal)) {
    const [lead, body, ...duplicates] = tail.split(proposal);
    if (!body || duplicates.length) return false;
    const boundary = body.indexOf("\n\n");
    if (boundary < 0 || fingerprint(body.slice(0, boundary)) !== coordinator) return false;
    suffix = lead + body.slice(boundary);
  }
  e.task.prompt = before + start + kept.join("\n\n") + end + suffix;
  messages[index] = { ...message, content: JSON.stringify(e) };
  return true;
}

const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;

// Only after the standard lookup directive check. Keep the current tool loop
// intact. A historical UUID is a locator, never an answer or access grant.
export function selectLookupHistory(messages: unknown): boolean {
  if (!Array.isArray(messages)) return false;
  const last = messages.findLastIndex(m => m?.role === "user");
  const text = chatObjective([messages[last]]);
  if (!text || !lookupCandidate(text)) return false;
  const key = /([A-Z]{2,12}-\d{1,10})[?.!]?$/i.exec(text)?.[1]?.toUpperCase();
  if (!key) return false;
  const active = JSON.parse(messages[last].content);
  const company = /^\/paperclip\/instances\/default\/isolated-workspaces\/([^/]+)\//.exec(active.workspace?.cwd)?.[1];
  if (!company || !uuid.test(company) || !uuid.test(active.task.identifier)) return false;
  const ids = new Set<string>();
  const instructions = [];
  const searches = new Set<string>();
  for (const m of messages.slice(0, last)) {
    if (m?.role === "system" || m?.role === "developer") instructions.push(m);
    else if (m?.role === "user") {
      if (!chatObjective([m])) return false;
      const prior = JSON.parse(m.content);
      if (prior.task.identifier !== active.task.identifier || prior.workspace?.cwd !== active.workspace.cwd ||
          prior.task.workMode !== "standard" || prior.planningContext ||
          /Current pending confirmation cards|Required quality outputs:|Onboarding conversation:/.test(prior.task.prompt)) return false;
    } else if (m?.role === "assistant") {
      if (Array.isArray(m.tool_calls)) for (const c of m.tool_calls) {
        if (c?.function?.name === "paperclip_search_tasks" && typeof c.id === "string") searches.add(c.id);
      }
    } else if (m?.role === "tool") {
      if (!searches.has(m.tool_call_id)) continue;
      try {
        const result = JSON.parse(JSON.parse(m.content).text);
        for (const item of result.tasks) {
          if (item?.identifier !== key) continue;
          if (item.companyId !== company || typeof item.id !== "string" || !uuid.test(item.id)) return false;
          ids.add(item.id);
        }
      } catch { return false; }
    } else return false;
  }
  if (ids.size !== 1 || !instructions.length) return false;
  active.task.prompt += "\n\nPrior search reference only: " + key + " = " + [...ids][0] +
    ". Fetch current data through authorized tools. If unavailable, report that and do not infer an answer.";
  const current = { ...messages[last], content: JSON.stringify(active) };
  messages.splice(0, last + 1, ...instructions, current);
  return true;
}
