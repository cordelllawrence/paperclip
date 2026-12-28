import { operatorFile } from "./operator-file.js";
import path from "node:path";
import type { Command } from "commander";
import { handleCommandError, printOutput } from "./common.js";

const keys = {
  url: "PAPERCLIP_DECISION_URL",
  model: "PAPERCLIP_DECISION_MODEL",
  timeoutMs: "PAPERCLIP_DECISION_TIMEOUT_MS",
  warmup: "PAPERCLIP_DECISION_WARMUP",
  profilePath: "PAPERCLIP_ORGANIZATIONAL_PROFILE_PATH",
};
const defaultPath = "/etc/paperclip-routing/decisions.json";
type Options = Partial<Record<keyof typeof keys, string>> & {
  config?: string; operatorEnv?: string; clear?: boolean; json?: boolean;
};

function settings(entries: Record<string, string>) {
  const url = entries[keys.url] ?? "";
  const model = entries[keys.model] ?? "";
  const timeoutMs = Number(entries[keys.timeoutMs] ?? "4000");
  const warmup = entries[keys.warmup] ?? "0";
  const profilePath = entries[keys.profilePath] ?? defaultPath;
  if (url || model) {
    const parsed = URL.canParse(url) ? new URL(url) : null;
    if (!parsed || !["https:", "http:"].includes(parsed.protocol) || parsed.username || parsed.password ||
        parsed.pathname !== "/v1/systemone" || !/^https?:\/\/[a-zA-Z0-9.:[\]_-]+\/v1\/systemone$/.test(url)) {
      throw new Error("Expected an HTTP(S) /v1/systemone URL without credentials, query or fragment");
    }
    if (!/^[a-zA-Z0-9_][a-zA-Z0-9_.:/-]*$/.test(model)) throw new Error("Expected an exact Ollama model tag");
  }
  if (!/^\d+$/.test(entries[keys.timeoutMs] ?? "4000") || !Number.isInteger(timeoutMs) || timeoutMs < 200 || timeoutMs > 5000) throw new Error("Timeout must be 200–5000 ms");
  if (!["0", "1"].includes(warmup)) throw new Error("Invalid warmup setting");
  if (!path.isAbsolute(profilePath) || /[\x00-\x1f"$`\\]/.test(profilePath)) throw new Error("Expected an absolute server profile path");
  return { url, model, timeoutMs, warmup: warmup === "1", profilePath };
}

export function decisionOperator(opts: Options) {
  const editing = Object.keys(keys).some(key => opts[key as keyof typeof keys] !== undefined);
  if (opts.clear && editing) throw new Error("Use --clear alone");
  const patch: Record<string, string> = Object.create(null);
  if (editing || opts.clear) {
    if (opts.clear) {
      Object.assign(patch, { [keys.url]: "", [keys.model]: "", [keys.timeoutMs]: "4000",
        [keys.warmup]: "0", [keys.profilePath]: defaultPath });
    } else {
      for (const key of Object.keys(keys) as (keyof typeof keys)[]) {
        const value = opts[key];
        if (value === undefined) continue;
        if (!value || (key === "warmup" && !["on", "off"].includes(value))) throw new Error("Invalid operator option");
        patch[keys[key]] = key === "warmup" ? (value === "on" ? "1" : "0") : value;
      }
    }
  }
  return operatorFile(opts, patch, settings);
}

export function registerDecisionOperator(group: Command) {
  group.command("operator").description("Inspect or edit local server .env settings. Restart after changes.")
    .option("--config <path>", "Server config whose sibling .env to use")
    .option("--operator-env <path>", "Explicit local environment file, including Compose .env")
    .option("--url <url>", "Trusted Ollama /v1/systemone URL")
    .option("--model <tag>", "Exact model tag")
    .option("--timeout-ms <ms>", "200–5000 milliseconds")
    .option("--warmup <mode>", "on or off")
    .option("--profile-path <path>", "Absolute role profile path inside the server")
    .option("--clear", "Disable the operator endpoint and reset defaults")
    .option("--json", "Print JSON")
    .action((opts: Options) => {
      try { printOutput(decisionOperator(opts), { json: opts.json }); }
      catch (error) { handleCommandError(error); }
    });
}
