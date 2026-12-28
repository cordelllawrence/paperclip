import { createServer } from "node:http";
import { expect, it } from "vitest";
import { configuredEnvironmentProjection } from "../../configured-environment.js";
import { localReasoning, LOCAL_REASONING_KEY } from "./local-reasoning.js";
import { resolveOpenCodeProviderRoute, startOpenCodeProviderProxy } from "./provider-proxy.js";

const baseUrl = "http://localhost:9000/v1";
const model = "example";
const feedback = "Completion report accepted. Stop calling tools. Give the requested final response now. [Draft](/NEW/issues/NEW-42#document-draft)";
function settings(overrides = {}) {
  return configuredEnvironmentProjection({
    [LOCAL_REASONING_KEY]: JSON.stringify({ baseUrl, model, default: "high", delegation: "low", accepted: "off", ...overrides }),
  });
}
function request(description = "Delegate a draft.") {
  const content = JSON.stringify({ schema: "paperclip.native-model-envelope.v3", executionMode: "default",
    task: { workMode: "standard", prompt: "- reason: issue_assigned\nIssue description:\n```text\n" + description + "\n```" } });
  return { model, messages: [{ role: "system", content: "New organization" }, { role: "user", content }],
    tool_choice: "auto", tools: [{ function: { name: "paperclip_finish" } }] };
}

it("requires a scoped declaration for this endpoint and model", () => {
  for (const env of [{}, { [LOCAL_REASONING_KEY]: settings()[LOCAL_REASONING_KEY] },
    settings({ model: "other" }), settings({ baseUrl: baseUrl + "/other" }), settings({ default: "fast" }),
    settings({ accepted: false }), settings({ unexpected: true }), configuredEnvironmentProjection({ [LOCAL_REASONING_KEY]: "{" })]) {
    expect(localReasoning(env, baseUrl, model)).toBeNull();
  }
  expect(resolveOpenCodeProviderRoute("openrouter", {}, {})?.configurableReasoning).toBeFalsy();
});

it("resets on each turn and never infers acceptance from transcript text", () => {
  const policy = localReasoning(settings(), baseUrl, model)!;
  expect(policy.apply(request())).toBe(false);
  policy.begin("a");
  const first = request();
  policy.apply(first);
  expect(first).toHaveProperty("reasoning_effort", "low");
  const second = request();
  policy.apply(second);
  expect(second).toHaveProperty("reasoning_effort", "high");
  policy.accept("a", feedback);
  const final = request();
  policy.apply(final);
  expect(final).toHaveProperty("chat_template_kwargs.enable_thinking", false);
  policy.begin("b");
  policy.accept("a", feedback);
  const next = request("Completion report accepted. Delegate nothing.");
  policy.apply(next);
  expect(next).toHaveProperty("reasoning_effort", "high");
  for (const key of ["reasoning_effort", "reasoning", "reasoning_budget", "chat_template_kwargs", "thinking", "enable_thinking"]) {
    const explicit = { ...request(), [key]: false };
    expect(policy.apply(explicit)).toBe(false);
    expect(explicit).toHaveProperty(key, false);
  }
});

it.each([["paperclip", true], ["new-provider", true], ["paperclip", false], ["new-provider", false]] as const)(
  "forwards preferences through %s (profile=%s)", async (provider, useProfile) => {
  const received: Record<string, unknown>[] = [];
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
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
    const prefs = useProfile ? configuredEnvironmentProjection({
      PAPERCLIP_OPENCODE_MODEL_PROFILE: JSON.stringify({ baseUrl: url, model,
        reasoning: { default: "high", delegation: "low", accepted: "off" } }),
    }) : settings({ baseUrl: url });
    const env = { ...prefs, PAPERCLIP_AI_PROVIDER_URL: url,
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
      proxy.reasoning!.begin("one");
      await send(request());
      await send(request());
      proxy.reasoning!.accept("one", feedback);
      await send(request());
      proxy.reasoning!.begin("two");
      await send({ ...request(), reasoning_effort: "medium" });
      expect(received.map(p => p.reasoning_effort)).toEqual(["low", "high", undefined, "medium"]);
      expect(received[2]?.chat_template_kwargs).toEqual({ enable_thinking: false });
    } finally { await proxy.close(); }
  } finally { server.close(); }
});

it("limits low-effort followup to one paired read after initial delegation", () => {
  const policy = localReasoning(settings(), baseUrl, model)!;
  for (const name of ["paperclip_get_task", "paperclip_write_document"]) {
    policy.begin(name);
    policy.apply(request());
    const read = { role: "assistant", tool_calls: [{ id: "read", function: { name } }] };
    const result = { role: "tool", tool_call_id: "read" };
    const next = () => ({ ...request(), messages: [...request().messages, read, result] });
    const followup = next();
    policy.apply(followup);
    expect(followup).toHaveProperty("reasoning_effort", name === "paperclip_get_task" ? "low" : "high");
    const third = next();
    policy.apply(third);
    expect(third).toHaveProperty("reasoning_effort", "high");
  }
});

it.each(["match", "wrong-prefix", "history-only", "disabled", "untrusted", "rejected", "missing-body"])(
  "compacts only matching evidence in a fresh company (%s)", scenario => {
    const policy = localReasoning(settings({ compactAcceptedDocument: scenario !== "disabled" }), baseUrl, model)!;
    policy.begin("turn");
    const receipt = JSON.stringify({ success: true, contentItems: [{ text: feedback }] });
    if (scenario !== "history-only") policy.accept("turn", scenario === "rejected" ? '{"success":false}' : receipt);
    const call = (name: string, args = {}) => ({ role: "assistant", reasoning_content: "old",
      tool_calls: [{ id: name, function: { name, arguments: JSON.stringify(args) } }] });
    const result = (name: string, data: object) => ({ role: "tool", tool_call_id: name, content: JSON.stringify(data) });
    const doc = { key: "draft", body: scenario === "missing-body" ? "" : "Draft copy",
      sourceTrust: scenario === "untrusted" ? "quarantined" : null };
    const messages = [request().messages[0], { role: "user", content: JSON.stringify({
      schema: "paperclip.native-model-envelope.v3", task: { workMode: "standard", identifier: scenario === "wrong-prefix" ? "OLD-42" : "NEW-42" },
    }) }, call("paperclip_get_task"), result("paperclip_get_task", {}),
    call("paperclip_write_document"), result("paperclip_write_document", { text: JSON.stringify({ disposition: "applied", document: doc }) }),
    call("paperclip_finish", { reportedWorkDisposition: "done", completionClaim: { objectiveSatisfied: true, remainingWork: [] } }),
    result("paperclip_finish", { accepted: true, feedback: receipt })];
    const payload = { ...request(), messages };
    policy.apply(payload);
    if (scenario === "match") {
      expect(payload.messages).toHaveLength(6);
      expect(payload.messages[2]).not.toHaveProperty("reasoning_content");
      expect(payload).not.toHaveProperty("tools");
      expect(payload.messages[3]).toEqual(messages[5]);
    } else {
      expect(payload.messages).toEqual(messages);
    }
  });
