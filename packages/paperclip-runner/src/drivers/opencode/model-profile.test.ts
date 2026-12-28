import { createServer } from "node:http";
import { expect, it } from "vitest";
import { configuredEnvironmentProjection } from "../../configured-environment.js";
import { modelProfile } from "./model-profile.js";
import { resolveOpenCodeProviderRoute, startOpenCodeProviderProxy } from "./provider-proxy.js";

const baseUrl = "http://endpoint.test/v1";
const model = "example";
const limit = { context: 16384, input: 12000, output: 2048 };
const key = "PAPERCLIP_OPENCODE_MODEL_PROFILE";
function environment(overrides = {}) {
  return configuredEnvironmentProjection({ [key]: JSON.stringify({ baseUrl, model, limit, alias: "large", ...overrides }) });
}
function route(url: string) {
  return resolveOpenCodeProviderRoute("local-test", {}, {
    PAPERCLIP_LOCAL_PROVIDERS: JSON.stringify({ "local-test": { baseUrl: url } }),
  })!;
}

it("requires a trusted profile, exact endpoint, model and valid limits", () => {
  expect(modelProfile(route(baseUrl), model, environment())?.limit).toEqual(limit);
  for (const env of [{}, { [key]: environment()[key] }, environment({ model: "other" }),
    environment({ baseUrl: baseUrl + "/other" }), environment({ limit: { ...limit, input: 16000 } }),
    environment({ alias: "bad alias" }), environment({ compactToolOutput: 1 }), environment({ extra: true }), environment({ compactGreetings: "yes" }),
    { ...environment(), PAPERCLIP_AI_PROVIDER_CONTEXT_WINDOW: "4096" }]) {
    expect(modelProfile(route(baseUrl), model, env)).toBeNull();
  }
  const managed = resolveOpenCodeProviderRoute("paperclip", { PAPERCLIP_AI_PROVIDER_URL: baseUrl }, {})!;
  expect(modelProfile(managed, model, environment())).toBeNull();
  expect(modelProfile(managed, model, environment({ alias: undefined }))?.limit).toEqual(limit);
});

it("uses the alias and output cap only on the wire, respecting smaller caller limits", async () => {
  const received: unknown[] = [];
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
    const proxy = await startOpenCodeProviderProxy(route(url), model, environment({ baseUrl: url, compactDocumentTasks: true, compactHistory: true }));
    try {
      for (const params of [{}, { max_tokens: 512 }, { max_completion_tokens: 4096 }]) {
        const response = await fetch(proxy.baseURL + "/chat/completions", { method: "POST",
          headers: { Authorization: "Bearer " + proxy.token, "Content-Type": "application/json" },
          body: JSON.stringify({ model, messages: [], ...params }) });
        expect(response.status).toBe(200);
        await response.text();
      }
      expect(received).toEqual([{ model: "large", messages: [], max_tokens: 2048 },
        { model: "large", messages: [], max_tokens: 512 }, { model: "large", messages: [], max_completion_tokens: 2048 }]);
      const names = ["finish", "block", "write_document", "read_task_document", "find_resources",
        "answer_consultation", "resolve_review"].map(name => "paperclip_" + name);
      const response = await fetch(proxy.baseURL + "/chat/completions", { method: "POST",
        headers: { Authorization: "Bearer " + proxy.token, "Content-Type": "application/json" },
        body: JSON.stringify({ model, tool_choice: "auto",
          tools: [...names, "bash"].map(name => ({ type: "function", function: { name } })),
          messages: [{ role: "user", content: JSON.stringify({ schema: "paperclip.native-model-envelope.v3",
            task: { identifier: "BOOK-1", prompt: "Paperclip tools only. Save a task document." } }) }],
        }) });
      expect(response.status).toBe(200);
      await response.text();
      expect(received.at(-1)).toMatchObject({ tools: names.map(name => ({ function: { name } })) });
      const wake = (identifier: string, reason: string) => ({ role: "user", content: JSON.stringify({
        schema: "paperclip.native-model-envelope.v3", task: { identifier, prompt: "- reason: " + reason },
      }) });
      const earlier = { role: "assistant", content: "Delegated.", tool_calls: [{ id: "task" }] };
      const reply = { role: "tool", tool_call_id: "task", content: "Saved." };
      const current = { role: "assistant", content: "", reasoning_content: "active" };
      for (const [id, reason, trim] of [
        ["BOOK-1", "issue_blocker_stalled", true],
        ["BOOK-2", "issue_blocker_stalled", false],
        ["BOOK-1", "issue_commented", false],
      ] as const) {
        const messages = [wake("BOOK-1", "issue_assigned"), { ...earlier, reasoning_content: "old" }, reply, wake(id, reason), current];
        const result = await fetch(proxy.baseURL + "/chat/completions", { method: "POST",
          headers: { Authorization: "Bearer " + proxy.token, "Content-Type": "application/json" },
          body: JSON.stringify({ model, messages }),
        });
        await result.text();
        expect((received.at(-1) as { messages: unknown[] }).messages).toEqual(trim
          ? [messages[0], earlier, reply, messages[3], current] : messages);
      }
    } finally { await proxy.close(); }
  } finally { server.close(); }
});
