import { Command } from "commander";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { registerDecisionModelCommands } from "../commands/client/decision-model.js";

const connectionId = "11111111-1111-4111-8111-111111111111";
const grantId = "22222222-2222-4222-8222-222222222222";
const companyId = "33333333-3333-4333-8333-333333333333";
const root = "http://localhost:3100/api/companies/" + companyId;
const path = root + "/decision-model";
const calls: Array<[string, string, unknown]> = [];
let answer: unknown;
const exitCode = process.exitCode;
async function run(name: string, ...args: string[]) {
  const program = new Command().exitOverride();
  registerDecisionModelCommands(program);
  await program.parseAsync(["decision-model", name, ...args, "--api-base", "http://localhost:3100",
    "--api-key", "fixture", "--json", ...(name === "instance-priority" ? [] : ["-C", companyId])], { from: "user" });
}
beforeEach(() => {
  answer = { ok: true };
  calls.length = 0;
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    calls.push([init.method ?? "GET", String(url), init.body ? JSON.parse(String(init.body)) : null]);
    return Response.json(answer);
  });
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(process, "exit").mockImplementation((() => { throw Error("exit"); }) as typeof process.exit);
});
afterEach(() => { process.exitCode = exitCode; vi.restoreAllMocks(); vi.unstubAllGlobals(); });

it("creates only a keyless, uninstalled local connection", async () => {
  await run("add-local", "--base-url", "http://localhost:11434/v1", "--model", "classifier", "--name", "Local");
  expect(calls).toEqual([["POST", root + "/ai-connections", { name: "Local", provider: "openai", method: "api_key",
    ownership: "shared", agentIds: [], allAgents: false, routing: { kind: "local", protocol: "chat", auth: "none",
      baseUrl: "http://localhost:11434/v1", models: [{ id: "classifier" }] } }]]);
});

it("lists choices without exposing connection internals", async () => {
  answer = { canManage: true, settings: null, choices: [{ id: connectionId, grantId, routing: { baseUrl: "private-host" } }] };
  await run("show");
  expect(calls).toEqual([["GET", path, null]]);
  expect(JSON.stringify(vi.mocked(console.log).mock.calls)).not.toContain("private-host");
});

it("separates selection, sponsored use, routing and disable", async () => {
  const ids = ["--connection-id", connectionId, "--grant-id", grantId];
  await run("select", ...ids);
  await run("select", ...ids, "--background");
  await run("routing", "--chat", "shadow", "--advice", "disabled");
  await run("disable");
  expect(calls).toEqual([
    ["PUT", path, { connectionId, grantId, enabled: true, allowBackground: false }],
    ["PUT", path, { connectionId, grantId, enabled: true, allowBackground: true }],
    ["PUT", path + "/local", { localChatMode: "shadow", localAdviceMode: "disabled" }],
    ["PUT", path, { connectionId: null, grantId: null, enabled: false, allowBackground: false }],
  ]);
});

it("sends only fixed tests and returns an unsuccessful exit code on a provider failure", async () => {
  await run("test", "--local");
  answer = { status: "failed" };
  await run("test");
  expect(process.exitCode).toBe(1);
  await run("history");
  expect(calls).toEqual([["POST", path + "/local/test", {}], ["POST", path + "/test", {}], ["GET", path + "/history?limit=100", null]]);
});

it("changes only the requested experimental switch", async () => {
  const url = "http://localhost:3100/api/instance/settings/experimental";
  answer = { enableDecisionPrioritization: false };
  await run("instance-priority");
  await run("instance-priority", "--set", "off");
  expect(calls).toEqual([["GET", url, null], ["PATCH", url, { enableDecisionPrioritization: false }]]);
});

it("rejects malformed IDs, unknown modes and public endpoints before dispatch", async () => {
  await expect(run("select", "--connection-id", "bad", "--grant-id", grantId)).rejects.toThrow("exit");
  await expect(run("routing", "--chat", "maybe", "--advice", "disabled")).rejects.toThrow("exit");
  await expect(run("add-local", "--base-url", "https://public.example/v1", "--model", "m", "--name", "test")).rejects.toThrow("exit");
  expect(calls).toHaveLength(0);
});
