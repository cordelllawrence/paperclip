import { Command } from "commander";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { decisionOperator } from "../commands/client/decision-operator.js";
import { registerDecisionModelCommands } from "../commands/client/decision-model.js";

let dir: string;
let operatorEnv: string;
const url = "http://127.0.0.1:11434/v1/systemone";
const model = "example:4b";
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "pc-operator-"));
  operatorEnv = join(dir, ".env");
});
afterEach(() => { vi.restoreAllMocks(); rmSync(dir, { recursive: true, force: true }); });

it("supports local config, idempotent changes, partial edits and reset", () => {
  const config = join(dir, "config.json");
  const opts = { config, url, model, timeoutMs: "250", warmup: "on", profilePath: "/etc/test file.json" };
  expect(decisionOperator(opts)).toMatchObject({ file: operatorEnv, changed: true, warmup: true, timeoutMs: 250 });
  expect(decisionOperator(opts).changed).toBe(false);
  expect(decisionOperator({ operatorEnv, warmup: "off" })).toMatchObject({ url, model, warmup: false });
  decisionOperator({ operatorEnv, clear: true });
  expect(decisionOperator({ operatorEnv })).toMatchObject({ url: "", model: "", warmup: false, timeoutMs: 4000 });
});

it("runs the registered CLI locally and preserves unrelated secrets and comments", async () => {
  const original = "PAPERCLIP_AGENT_JWT_SECRET=private_value\n# hello\n";
  writeFileSync(operatorEnv, original);
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  const program = new Command();
  registerDecisionModelCommands(program);
  await program.parseAsync(["decision-model", "operator", "--operator-env", operatorEnv,
    "--url", url, "--model", model, "--json"], { from: "user" });
  const output = log.mock.calls[0][0];
  expect(JSON.parse(output)).toMatchObject({ url, model, restartRequired: true });
  expect(output).not.toContain("private_value");
  expect(readFileSync(operatorEnv, "utf8").startsWith(original)).toBe(true);
});

it("rejects unsafe settings before writing and can clear an invalid legacy URL", () => {
  const original = "PAPERCLIP_DECISION_URL=http://user:private@localhost/v1/systemone\n";
  writeFileSync(operatorEnv, original);
  expect(() => decisionOperator({ operatorEnv })).toThrow(/without credentials/);
  for (const invalid of [{ url: url + "?key=test" }, { url: "https://host/v1" },
    { timeoutMs: "5001" }, { model: "tag\nOTHER=123" }, { profilePath: "relative" },
    { warmup: "true" }, { clear: true }]) {
    expect(() => decisionOperator({ operatorEnv, url, model, ...invalid })).toThrow();
    expect(readFileSync(operatorEnv, "utf8")).toBe(original);
  }
  expect(decisionOperator({ operatorEnv, clear: true }).url).toBe("");
});
