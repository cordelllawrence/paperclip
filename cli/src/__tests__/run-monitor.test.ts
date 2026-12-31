import { describe, it, expect, afterEach, vi } from "vitest";
import { Command } from "commander";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { registerRunMonitor, runMonitor } from "../commands/client/run-monitor.js";

describe("local run monitor settings", () => {
  const dirs: string[] = [];
  function setup() {
    const dir = mkdtempSync(join(tmpdir(), "pc-monitor-"));
    dirs.push(dir);
    const operatorEnv = join(dir, ".env");
    writeFileSync(operatorEnv, "OTHER_SECRET=unrelated\n");
    return { operatorEnv };
  }
  afterEach(() => {
    vi.restoreAllMocks();
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it("supports JSON inspection, partial updates, idempotence and reset without printing unrelated values", async () => {
    const options = setup();
    const program = new Command();
    registerRunMonitor(program);
    const output = vi.spyOn(console, "log").mockImplementation(() => {});
    await program.parseAsync(["run-monitor", "--operator-env", options.operatorEnv, "--json",
      "--set", "GAP_WATCH_MODE=observe", "--set", "GAP_WATCH_EVERY_MS=5000"], { from: "user" });
    const json = String(output.mock.calls[0]![0]);
    expect(json).not.toContain("unrelated");
    expect(JSON.parse(json)).toMatchObject({ changed: true, restartRequired: true, settings: { GAP_WATCH_MODE: "observe" } });
    expect(runMonitor({ ...options, set: ["GAP_WATCH_EVERY_MS=5000"] }).changed).toBe(false);
    expect(runMonitor(options).settings.GAP_WATCH_MODE).toBe("observe");
    expect(runMonitor({ ...options, clear: true }).settings.GAP_WATCH_MODE).toBe("off");
    expect(readFileSync(options.operatorEnv, "utf8")).toContain("OTHER_SECRET=unrelated");
  });

  it("enables a bounded grace period explicitly and resets to the original deadline", () => {
    const options = setup();
    expect(runMonitor({ ...options, set: ["TURN_PROGRESS_GRACE_SEC=120"] }).settings.TURN_PROGRESS_GRACE_SEC).toBe("120");
    expect(runMonitor({ ...options, clear: true }).settings.TURN_PROGRESS_GRACE_SEC).toBe("0");
  });

  it("rejects invalid settings atomically and refuses symlink destinations", () => {
    const options = setup();
    for (const value of ["TURN_PROGRESS_GRACE_SEC=301", "TURN_PROGRESS_GRACE_SEC=-1", "OTHER_SECRET=0", "GAP_WATCH_MODE=on", "CEILING_WATCH_EVERY_MS=0",
      "HOT_READ_METRICS_EVERY_MS=2147483648", "GAP_WATCH_MODE=observe\nSECRET=1", "__proto__=1"]) {
      expect(() => runMonitor({ ...options, set: ["GAP_WATCH_MODE=observe", value] })).toThrow();
    }
    expect(readFileSync(options.operatorEnv, "utf8")).toBe("OTHER_SECRET=unrelated\n");
    symlinkSync(options.operatorEnv, options.operatorEnv + ".link");
    expect(() => runMonitor({ operatorEnv: options.operatorEnv + ".link", clear: true })).toThrow(/regular/);
  });
});

describe("portable operator profiles", () => {
  it("exports only supported settings and detects drift without changing the target", () => {
    const dir = mkdtempSync(join(tmpdir(), "profile-"));
    try {
      const source = join(dir, "source.env");
      const operatorEnv = join(dir, "new.env");
      const profile = join(dir, "baseline.json");
      writeFileSync(source, "SECRET=private\nPAPERCLIP_LIMIT_EXPLORATION=1\nPAPERCLIP_CONCISE_COMPLETION=1\nPAPERCLIP_GAP_WATCH_MODE=annotate\nPAPERCLIP_WORKSPACE_HARVEST_ENABLED=1\n");
      const exported = runMonitor({ operatorEnv: source, exportProfile: true });
      expect(Object.keys(exported).sort()).toEqual(["settings", "version"]);
      expect(JSON.stringify(exported)).not.toContain("private");
      writeFileSync(profile, JSON.stringify(exported));
      writeFileSync(operatorEnv, "KEEP=yes\n");
      const check = runMonitor({ operatorEnv, profile, check: true });
      expect(check).toMatchObject({ changed: false, drift: expect.arrayContaining(["LIMIT_EXPLORATION","CONCISE_COMPLETION","GAP_WATCH_MODE","WORKSPACE_HARVEST_ENABLED"]) });
      expect(readFileSync(operatorEnv, "utf8")).toBe("KEEP=yes\n");
      expect(runMonitor({ operatorEnv, profile }).changed).toBe(true);
      expect(runMonitor({ operatorEnv, profile }).changed).toBe(false);
      expect(runMonitor({ operatorEnv, profile, check: true }).drift).toEqual([]);
      expect(readFileSync(operatorEnv, "utf8")).toContain("KEEP=yes");
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it("rejects unsupported and contradictory profiles before writing", () => {
    const dir = mkdtempSync(join(tmpdir(), "profile-"));
    try {
      const operatorEnv = join(dir, ".env");
      const profile = join(dir, "settings.json");
      writeFileSync(operatorEnv, "PAPERCLIP_GAP_WATCH_DISABLED=1\n");
      for (const settings of [{}, { SECRET: "1" }, { LIMIT_EXPLORATION: "2" }, { LIMIT_EXPLORATION: 1 },
        { GAP_WATCH_MODE: "annotate" }, { WORKSPACE_HARVEST_ENABLED: "1" }]) {
        writeFileSync(profile, JSON.stringify({ version: 1, settings }));
        expect(() => runMonitor({ operatorEnv, profile })).toThrow();
      }
      expect(() => runMonitor({ operatorEnv, check: true })).toThrow();
      expect(() => runMonitor({ operatorEnv, profile, clear: true })).toThrow();
      expect(readFileSync(operatorEnv, "utf8")).toBe("PAPERCLIP_GAP_WATCH_DISABLED=1\n");
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

it("checks partial profiles against the destination and rejects unknown versions", () => {
  const dir = mkdtempSync(join(tmpdir(), "profile-"));
  try {
    const operatorEnv = join(dir, ".env");
    const profile = join(dir, "settings.json");
    writeFileSync(operatorEnv, "PAPERCLIP_GAP_WATCH_MODE=annotate\nPAPERCLIP_GAP_WATCH_LOOKBACK_MIN=2880\n");
    const settings = { WORKSPACE_HARVEST_ENABLED: "1", LIMIT_EXPLORATION: "1" };
    writeFileSync(profile, JSON.stringify({ version: 2, settings }));
    expect(() => runMonitor({ operatorEnv, profile })).toThrow(/version/);
    writeFileSync(profile, JSON.stringify({ version: 1, settings }));
    expect(runMonitor({ operatorEnv, profile }).settings).toMatchObject({
      ...settings, GAP_WATCH_LOOKBACK_MIN: "2880", GAP_WATCH_MODE: "annotate",
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
