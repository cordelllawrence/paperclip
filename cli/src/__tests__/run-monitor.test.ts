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
