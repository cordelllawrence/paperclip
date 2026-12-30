import { createServer } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { configuredEnvironmentProjection } from "../../configured-environment.js";
import { CAPABILITY_SEMANTIC_TOOL_CATALOG } from "../../semantic-tools/catalog.js";
import { OpenCodeServerDriver, resolvePinnedOpenCodeCommand } from "./opencode-server-driver.js";

it.each([false, true])("recovers a looping question through pinned OpenCode (repeats: %s)", async repeats => {
  const root = await mkdtemp(join(tmpdir(), "question-retry-"));
  const schemas: any[] = [];
  const calls: unknown[] = [];
  const name = "paperclip_request_human_input";
  const model = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw);
    const tool = body.tools?.find((entry: any) => entry.function.name === name);
    schemas.push(tool?.function.parameters);
    const index = schemas.length;
    const args = index === 1 || repeats ? `{"interactionKind":"questions","payload":{"questionSet':{'schema':'x'}` + "</function>".repeat(16)
      : JSON.stringify({ interactionKind: "questions", title: "Audience", prompt: "Choose an audience",
        continuationPolicy: "wake_assignee", idempotencyKey: "ask-audience", questionOptions: ["Owners", "Visitors"] });
    const call = index <= (repeats ? 4 : 2);
    const delta = call ? { role: "assistant", tool_calls: [{ index: 0, id: "call-" + index, type: "function", function: { name, arguments: args } }] }
      : { role: "assistant", content: "Finished fixture." };
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    for (const [part, reason] of [[delta, null], [{}, call ? "tool_calls" : "stop"]]) {
      res.write("data: " + JSON.stringify({ id: "chatcmpl-fixture", object: "chat.completion.chunk", created: 1,
        model: "qualification", choices: [{ index: 0, delta: part, finish_reason: reason }] }) + "\n\n");
    }
    res.end("data: [DONE]\n\n");
  });
  await new Promise<void>(resolve => model.listen(0, "127.0.0.1", resolve));
  const address = model.address();
  if (!address || typeof address === "string") throw Error("Missing fixture port");
  const baseUrl = "http://127.0.0.1:" + address.port + "/v1";
  const tool = CAPABILITY_SEMANTIC_TOOL_CATALOG.find(t => t.operationId === "request_human_input")!;
  const driver = new OpenCodeServerDriver({
    command: resolvePinnedOpenCodeCommand(), model: "paperclip/qualification",
    runtimeDirectory: root, conversationMode: "prepared", permissionMode: "deny",
    dynamicTools: [{ name: tool.operationId, inputSchema: tool.inputSchema, description: tool.description }],
    dynamicToolHandler: async call => { calls.push(call.arguments); return { success: true, contentItems: [{ type: "text", text: "Recorded" }] }; },
    environment: { PATH: process.env.PATH, PAPERCLIP_AI_PROVIDER_URL: baseUrl, PAPERCLIP_AI_PROVIDER_KEY: "fixture",
      ...configuredEnvironmentProjection({ PAPERCLIP_PREFER_TASK_QUESTIONS: "1",
        PAPERCLIP_OPENCODE_MODEL_PROFILE: JSON.stringify({ baseUrl, model: "qualification" }) }) },
  });
  let opened: Awaited<ReturnType<typeof driver.openSession>> | undefined;
  try {
    const session = opened = await driver.openSession({ runId: "question-run", normalizedSessionId: "test", workingDirectory: root });
    const terminal = (async () => {
      for await (const event of session.events()) {
        if (event.eventType === "turn.failed") {
          expect(event.payload.error).toMatchObject({ code: "opencode_repeated_question_loop", retryable: false });
        }
        if (["turn.failed", "turn.completed", "turn.cancelled"].includes(event.eventType)) return event.eventType;
      }
    })();
    await session.startTurn({ message: { role: "user", text: "Ask the board to pick an audience." } });
    expect(await terminal).toBe(repeats ? "turn.failed" : "turn.completed");
    expect(schemas[0].properties).toHaveProperty("questionOptions");
    expect(schemas[0].properties).toHaveProperty("payload");
    expect(schemas[1].required).toContain("questionOptions");
    expect(schemas[1].properties).not.toHaveProperty("payload");
    if (repeats) {
      expect(schemas).toHaveLength(3);
      expect(calls).toHaveLength(0);
      return;
    }
    expect(schemas[2].properties).toHaveProperty("payload");
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ payload: { questionSet: { questions: [{ answerMode: "single_select" }] } } });
  } finally {
    await opened?.close({ reason: "test" });
    model.closeAllConnections();
    model.close();
    await rm(root, { recursive: true, force: true });
  }
}, 30_000);
