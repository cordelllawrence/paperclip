import type { Command } from "commander";
import { handleCommandError, printOutput } from "./common.js";
import { operatorFile, type OperatorFile } from "./operator-file.js";

const defaults = {
  TURN_PROGRESS_GRACE_SEC: "0",
  GAP_WATCH_MODE: "off",
  GAP_WATCH_DISABLED: "0",
  GAP_WATCH_EVERY_MS: "120000",
  GAP_WATCH_LOOKBACK_MIN: "90",
  GAP_WATCH_PATTERN_D_MIN_MS: "120000",
  GAP_WATCH_PATTERN_F_MIN_MIN: "30",
  WORKSPACE_HARVEST_ENABLED: "0",
  WORKSPACE_HARVEST_DISABLED: "0",
  CEILING_WATCH_DISABLED: "0",
  CEILING_WATCH_EVERY_MS: "3600000",
  CEILING_WATCH_LOOKBACK_MIN: "90",
  HOT_READ_METRICS_DISABLED: "0",
  HOT_READ_METRICS_EVERY_MS: "900000",
  HOT_READ_METRICS_WINDOW_MS: "900000",
  CONCISE_COMPLETION: "0",
};
type Options = OperatorFile & { set?: string[]; clear?: boolean; json?: boolean };

function validate(key: string, value: string) {
  const valid = key === "GAP_WATCH_MODE" ? ["off", "observe", "annotate"].includes(value)
    : key === "TURN_PROGRESS_GRACE_SEC" ? /^(0|[1-9][0-9]{0,2})$/.test(value) && Number(value) <= 300
    : /_(DISABLED|ENABLED)$/.test(key) || key === "CONCISE_COMPLETION" ? ["0", "1"].includes(value)
    : /^[1-9][0-9]*$/.test(value) && Number(value) <= 2_147_483_647 &&
      (!key.endsWith("_EVERY_MS") || Number(value) >= 1000);
  if (!valid) throw new Error("Invalid value for " + key);
}

export function runMonitor(opts: Options) {
  if (opts.clear && opts.set?.length) throw new Error("Use --clear alone");
  const patch: Record<string, string> = Object.create(null);
  if (opts.clear) {
    for (const [key, value] of Object.entries(defaults)) patch["PAPERCLIP_" + key] = value;
  }
  for (const entry of opts.set ?? []) {
    const [key, ...rest] = entry.split("=");
    if (!key || !Object.hasOwn(defaults, key) || rest.length !== 1) throw new Error("Expected a supported monitor KEY=value");
    validate(key, rest[0]!);
    patch["PAPERCLIP_" + key] = rest[0]!;
  }
  return operatorFile(opts, patch, entries => {
    const settings = { ...defaults };
    for (const key of Object.keys(defaults) as (keyof typeof defaults)[]) {
      const value = entries["PAPERCLIP_" + key] ?? defaults[key];
      validate(key, value);
      settings[key] = value;
    }
    return { settings };
  });
}

export function registerRunMonitor(program: Command) {
  program.command("run-monitor")
    .description("Inspect or update the local server environment file. Restart the server after changes.")
    .option("--config <path>", "Use the .env beside this server config")
    .option("--operator-env <path>", "Explicit server environment file")
    .option("--set <KEY=value>", "Set a monitor option without the PAPERCLIP_ prefix. Repeat for multiple options.",
      (value: string, all: string[]) => [...all, value], [])
    .option("--clear", "Restore monitor defaults including gap watch off")
    .option("--json", "Print JSON")
    .action((opts: Options) => {
      try { printOutput(runMonitor(opts), { json: opts.json }); }
      catch (error) { handleCommandError(error); }
    });
}
