import { readFileSync } from "node:fs";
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
  LIMIT_EXPLORATION: "0",
  CONCISE_COMPLETION: "0",
};
type Options = OperatorFile & { set?: string[]; clear?: boolean; json?: boolean; profile?: string; check?: boolean; exportProfile?: boolean };

function validate(key: string, value: string) {
  const valid = key === "GAP_WATCH_MODE" ? ["off", "observe", "annotate"].includes(value)
    : key === "TURN_PROGRESS_GRACE_SEC" ? /^(0|[1-9][0-9]{0,2})$/.test(value) && Number(value) <= 300
    : /_(DISABLED|ENABLED)$/.test(key) || key === "CONCISE_COMPLETION" || key === "LIMIT_EXPLORATION" ? ["0", "1"].includes(value)
    : /^[1-9][0-9]*$/.test(value) && Number(value) <= 2_147_483_647 &&
      (!key.endsWith("_EVERY_MS") || Number(value) >= 1000);
  if (!valid) throw new Error("Invalid value for " + key);
}

type Key = keyof typeof defaults;
type Profile = { version: 1; settings: Partial<typeof defaults> };

function readProfile(file: string): Profile["settings"] {
  let input;
  try {
    input = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    throw new Error("Cannot read monitor profile JSON");
  }
  if (input?.version !== 1 || Object.keys(input).length !== 2 || !input.settings ||
      typeof input.settings !== "object" || Array.isArray(input.settings) || !Object.keys(input.settings).length) {
    throw new Error("Expected a version 1 monitor profile with nonempty settings");
  }
  for (const [key, value] of Object.entries(input.settings)) {
    if (!Object.hasOwn(defaults, key) || typeof value !== "string") throw new Error("Unsupported monitor profile setting");
    validate(key, value);
  }
  return input.settings;
}

function checkDependencies(settings: typeof defaults) {
  if (settings.GAP_WATCH_MODE !== "off" && settings.GAP_WATCH_DISABLED === "1") {
    throw new Error("GAP_WATCH_DISABLED overrides the selected Gap Watch mode");
  }
  if (settings.WORKSPACE_HARVEST_ENABLED === "1" &&
      (settings.GAP_WATCH_MODE !== "annotate" || settings.WORKSPACE_HARVEST_DISABLED === "1")) {
    throw new Error("Workspace harvesting requires Gap Watch annotate mode and harvesting disabled flag set to 0");
  }
}

function monitorFile(opts: Options) {
  if (opts.check && !opts.profile) throw new Error("--check requires --profile");
  if (opts.profile !== undefined && (!opts.profile || opts.clear || opts.set?.length || opts.exportProfile)) {
    throw new Error("Use --profile with a path and without --set, --clear or --export-profile");
  }
  if (opts.exportProfile && (opts.clear || opts.set?.length)) throw new Error("Export is read-only");
  const desired = opts.profile ? readProfile(opts.profile) : undefined;
  if (opts.clear && opts.set?.length) throw new Error("Use --clear alone");
  const patch: Record<string, string> = Object.create(null);
  if (desired && !opts.check) {
    for (const [key, value] of Object.entries(desired)) patch["PAPERCLIP_" + key] = value;
  }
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
    if (desired) {
      checkDependencies({ ...settings, ...desired });
      const drift = (Object.keys(desired) as Key[]).filter(key => settings[key] !== desired[key]);
      return { settings, drift };
    }
    if (opts.exportProfile) checkDependencies(settings);
    return { settings, drift: undefined };
  });
}

export function runMonitor(opts: Options & { exportProfile: true }): Profile;
export function runMonitor(opts: Options & { exportProfile?: false }): ReturnType<typeof monitorFile>;
export function runMonitor(opts: Options): Profile | ReturnType<typeof monitorFile>;
export function runMonitor(opts: Options): Profile | ReturnType<typeof monitorFile> {
  const result = monitorFile(opts);
  return opts.exportProfile ? { version: 1, settings: result.settings } : result;
}

export function registerRunMonitor(program: Command) {
  program.command("run-monitor")
    .description("Inspect or update the local server environment file. Restart the server after changes.")
    .option("--config <path>", "Use the .env beside this server config")
    .option("--operator-env <path>", "Explicit server environment file")
    .option("--set <KEY=value>", "Set a monitor option without the PAPERCLIP_ prefix. Repeat for multiple options.",
      (value: string, all: string[]) => [...all, value], [])
    .option("--export-profile", "Print a portable JSON profile of supported monitor settings")
    .option("--profile <path>", "Apply a versioned JSON monitor profile to the server environment file")
    .option("--check", "Compare the file with --profile without writing. Exit 2 on drift.")
    .option("--clear", "Restore monitor defaults including gap watch off")
    .option("--json", "Print JSON")
    .action((opts: Options) => {
      try {
        const result = runMonitor(opts);
        printOutput(result, { json: opts.exportProfile || opts.json });
        if ("drift" in result && result.drift?.length) process.exitCode = 2;
      }
      catch (error) { handleCommandError(error); }
    });
}
