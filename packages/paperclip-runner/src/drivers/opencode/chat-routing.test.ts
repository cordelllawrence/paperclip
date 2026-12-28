import { createServer } from "node:http";
import { resolveOpenCodeProviderRoute, startOpenCodeProviderProxy } from "./provider-proxy.js";
import { expect, it, vi } from "vitest";
import { configuredEnvironmentProjection } from "../../configured-environment.js";
import { configuredOpenCodeEnvironment } from "./environment.js";
import { compactLookupHistory, createRouter, lookupCandidate, lookupCatalog, routingConfig, shadowVerdict } from "./chat-routing.js";

function message(text: string, extra = {}) {
  return { role: "user", content: JSON.stringify({
    schema: "paperclip.native-model-envelope.v3", task: { title: "Chat with Editor" },
    requestedSkills: [], interactionResponses: [], completionContract: { criteria: [
      { id: "objective", requirement: "Address this request in the current authorized conversation response: " + text },
    ] }, ...extra,
  }) };
}
const status = message("What is the status of DEMO-42?");
const lookup = () => ({ verdict: "LOOKUP", reason: "classifier" });

it("loads only valid bounded settings and fails closed", async () => {
  const policy = { mode: "enforced", timeout_ms: 4000, url: "http://decision.example/v1/systemone", model: "example" };
  const key = "PAPERCLIP_LOCAL_CHAT_POLICY";
  const env = configuredEnvironmentProjection({ [key]: JSON.stringify(policy) });
  expect((await routingConfig({ [key]: JSON.stringify(policy) })).mode).toBe("disabled");
  for (const text of ["{", JSON.stringify({...policy, timeout_ms: 0}), JSON.stringify({...policy, mode:"oops"})]) {
    expect((await routingConfig(configuredEnvironmentProjection({ [key]: text }))).mode).toBe("disabled");
  }
  expect((await routingConfig(env)).mode).toBe("enforced");
  expect(configuredOpenCodeEnvironment(env)[key]).toBeUndefined();
});

it("uses one decision for a tool loop, guards mixed tasks and honors the off switch", async () => {
  let mode: "enforced" | "disabled" = "enforced";
  const decide = vi.fn(async () => lookup());
  const route = createRouter(async () => ({mode, timeout_ms: 4000}), decide);
  expect(await route([status],[],false)).toBe(true);
  expect(await route([status,{role:"tool"}],[],false)).toBe(true);
  expect(decide).toHaveBeenCalledTimes(1);
  mode = "disabled";
  expect(await route([status],[],false)).toBe(false);
  expect(decide).toHaveBeenCalledTimes(1);
  mode = "enforced";
  for (const text of ["Show DEMO-41 and delete it", "Hi", "Assign DEMO-42", "Yes", "Update DEMO-42"]) {
    expect(await route([message(text)],[],false)).toBe(false);
  }
});
it("guards context, pending interactions and custody, and never waits for a shadow decision", async () => {
  const decide = vi.fn(async () => new Promise<ReturnType<typeof lookup>>(() => {}));
  const route = createRouter(async () => ({ mode:"shadow",timeout_ms:4000 }),decide);
  expect(await route([status],["DEMO-42"],false)).toBe(false);
  expect(await route([message("Show DEMO-41",{interactionResponses:[{}]})],[],false)).toBe(false);
  expect(decide).not.toHaveBeenCalled();
  expect(await route([status],[],false)).toBe(false);
  expect(decide).toHaveBeenCalledTimes(1);
  expect((await shadowVerdict("Respond to the current conversation context.", async () => Response.error())).reason).toBe("context");
});
it("never synthesizes permissions and preserves declared order", () => {
  const tools = ["get_identity","get_task","get_task_context","get_task_history","search_tasks",
    "list_agents","list_projects","list_task_documents","read_task_document","read_tool_result",
    "send_chat_message","block","finish"].map(name=>({function:{name:"paperclip_"+name}}));
  expect(lookupCatalog([...tools,{function:{name:"bash"}}])).toEqual(tools);
  expect(lookupCatalog(tools.slice(1))).toBeNull();
  expect(lookupCatalog([...tools,tools[0]])).toBeNull();
  expect(lookupCandidate("Read document storage-check on DEMO-42.")).toBe(true);
});

it("only deduplicates identical guidance from earlier turns of the same chat", () => {
  function turn(id: string, policy = "original") {
    return message("Show DEMO-42", { task: { title: "Chat with CEO", identifier: id,
      prompt: ["wake", "Task question guidance:\npolicy", "Chat mode directive:\n" + policy,
        "Areas and responsibilities:\nteam", "unique tail"].join("\n\n") } });
  }
  const old = turn("a");
  const rest = [turn("b"), turn("a","changed"), {role:"user",content:"plain"},
    {role:"assistant",content:"answer"}, turn("a"), {role:"tool",content:"receipt"}];
  const expected = structuredClone(rest);
  const messages = [old, ...rest];
  expect(compactLookupHistory(messages)).toBe(1);
  expect(messages.slice(1)).toEqual(expected);
  expect(messages[0].content).toContain("unique tail");
  expect(messages[0].content).toContain("Show DEMO-42");
  expect(messages[0].content).not.toContain("Chat mode directive");
  expect(old.content).toContain("Chat mode directive");
  expect(compactLookupHistory(messages)).toBe(0);
  expect(compactLookupHistory([old, {role:"user",content:"missing"}])).toBe(0);
});

it("uses the controller endpoint for a new company and applies only confirmed lookups", async () => {
  const url = "http://local.example/v1/systemone";
  const sender = vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
    Response.json({ answers: { route: { type: "choice", choice: "LOOKUP" } } }));
  try {
    for (const mode of ["disabled", "shadow", "enforced"]) {
      const environment = configuredEnvironmentProjection({
        PAPERCLIP_LOCAL_CHAT_POLICY: JSON.stringify({ mode, url, model: "decision", timeout_ms: 500 }),
      });
      const route = createRouter(() => routingConfig(environment));
      expect(await route([message("Show NEW-42")], [], false)).toBe(mode === "enforced");
    }
    expect(sender).toHaveBeenCalledTimes(2);
    for (const [target, init] of sender.mock.calls) {
      expect(target).toBe(url);
      expect(JSON.parse(String(init?.body))).toMatchObject({ model: "decision", state: "Show NEW-42" });
    }
  } finally { sender.mockRestore(); }
});

it.each(["shadow", "enforced", "invalid"])("checks local routing through the proxy (%s)", async mode => {
  const provider = "paperclip", model = "example";
  let calls = 0;
  const received: Record<string, unknown>[] = [];
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    if (req.url === "/v1/systemone") {
      calls++;
      const choice = mode === "invalid" ? "UNKNOWN" : "LOOKUP";
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ answers: { route: { type: "choice", choice } } }));
      return;
    }
    received.push(JSON.parse(body));
    res.writeHead(200, { "content-type": "application/json" }).end("{}");
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  try {
    const address = server.address();
    if (!address || typeof address === "string") throw Error("No address");
    const url = `http://127.0.0.1:${address.port}/v1`;
    const env = { ...configuredEnvironmentProjection({ PAPERCLIP_LOCAL_CHAT_POLICY: JSON.stringify({ mode: mode === "shadow" ? mode : "enforced", url: url + "/systemone", model: "decision", timeout_ms: 3000 }) }), PAPERCLIP_AI_PROVIDER_URL: url,
      PAPERCLIP_LOCAL_PROVIDERS: JSON.stringify({ [provider]: { baseUrl: url } }) };
    const route = resolveOpenCodeProviderRoute(provider, env, env)!;
    const proxy = await startOpenCodeProviderProxy(route, model, env);
    try {
      const send = async (payload: object) => {
        const response = await fetch(proxy.baseURL + "/chat/completions", { method: "POST",
          headers: { Authorization: "Bearer " + proxy.token, "Content-Type": "application/json" }, body: JSON.stringify(payload) });
        expect(response.status).toBe(200);
        await response.text();
      };
      const tools = ["get_identity","get_task","get_task_context","get_task_history","search_tasks",
        "list_agents","list_projects","list_task_documents","read_task_document","read_tool_result",
        "send_chat_message","block","finish"].map(name=>({function:{name:"paperclip_"+name}}));
      const getTask = { function: { name: "paperclip_get_task", description: "Original scope.",
        parameters: { properties: { identifier: { type: "string" } } } } };
      tools[1] = getTask;
      const full = [...tools, { function: { name: "bash" } }];
      const question = message("What is the status of NEW-42?");
      for (const other of ["Show NEW-42", "What is the status of NEW-42 and NEW-43?", "What is the status of NEW-42? Close it."]) {
        expect(lookupCatalog(full, [question, message(other)])).toEqual(tools);
      }
      await send({ model, messages: [question], tools: full, tool_choice: "auto" });
      expect(calls).toBe(1);
      const expected: unknown[] = structuredClone(tools);
      expected[1] = { function: { ...getTask.function, description:
        'For this status request call paperclip_get_task with {"identifier":"NEW-42"}. The chat UUID identifies another record. Original scope.' } };
      expect(received[0]?.tools).toEqual(mode === "enforced" ? expected : full);
      expect(getTask.function.description).toBe("Original scope.");
    } finally { await proxy.close(); }
  } finally { server.close(); }
});
