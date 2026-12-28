import { mkdir, mkdtemp, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Logger } from "pino";
import { type Db, issueComments, issueWorkProducts } from "@paperclipai/db";
import { runGapWatchTick, startGapWatch } from "./gap-watch.js";
import { materializeIsolatedTaskDirectory } from "./isolated-task-directory.js";

const logger = { info: vi.fn(), warn: vi.fn() } as unknown as Logger;
const companyId = "new-co";
const issueId = "sample-task";
const workspaceId = "new-workspace";
const run = { id: "example-run", issueId, companyId, workspaceId };
let home: string;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "watch-"));
  vi.stubEnv("PAPERCLIP_HOME", home);
  vi.stubEnv("PAPERCLIP_INSTANCE_ID", "fresh");
  for (const key of ["GAP_WATCH_MODE", "GAP_WATCH_DISABLED", "WORKSPACE_HARVEST_ENABLED", "WORKSPACE_HARVEST_DISABLED"])
    vi.stubEnv("PAPERCLIP_" + key, undefined);
});
afterEach(async () => {
  vi.unstubAllEnvs();
  vi.useRealTimers();
  vi.clearAllMocks();
  await rm(home, { recursive: true, force: true });
});

// Script the rows from each query and record all writes. Unexpected reads fail.
function fixture(...results: unknown[][]) {
  const writes: Array<{ table: unknown; values: unknown }> = [];
  const select = vi.fn(() => {
    const rows = results.shift();
    if (!rows) throw Error("Unexpected query");
    const query = {
      from: () => query, where: () => query, orderBy: () => query, leftJoin: () => query, innerJoin: () => query,
      limit: () => rows, then: (resolve: (value: unknown[]) => void) => resolve(rows),
    };
    return query;
  });
  const db = { select, insert: (table: unknown) => ({ values: (values: unknown) => writes.push({ table, values }) }) } as unknown as Db;
  return { db, writes, select, results };
}

it.each([undefined, "off", "invalid"])("does no work without explicit enablement (%s)", async mode => {
  vi.stubEnv("PAPERCLIP_GAP_WATCH_MODE", mode);
  vi.stubEnv("PAPERCLIP_WORKSPACE_HARVEST_ENABLED", "1");
  vi.useFakeTimers();
  const { db, select } = fixture();
  const stop = startGapWatch(db, logger);
  expect(vi.getTimerCount()).toBe(0);
  await runGapWatchTick(db, logger);
  expect(select).not.toHaveBeenCalled();
  stop();
});

it("honors the old master kill switch", async () => {
  vi.stubEnv("PAPERCLIP_GAP_WATCH_MODE", "annotate");
  vi.stubEnv("PAPERCLIP_GAP_WATCH_DISABLED", "1");
  await runGapWatchTick(fixture().db, logger);
});

it("does not classify a blocked result as a missing finish", async () => {
  vi.stubEnv("PAPERCLIP_GAP_WATCH_MODE", "annotate");
  const probe = fixture([run], [{ disposition: "blocked" }], [], [], [], []);
  await runGapWatchTick(probe.db, logger);
  expect(probe.results).toHaveLength(0);
  expect(probe.writes).toHaveLength(0);
});

it.each(["observe", "annotate", "harvest", "disabled", "repeat"])("scopes writes in %s mode", async mode => {
  vi.stubEnv("PAPERCLIP_GAP_WATCH_MODE", mode === "observe" ? "observe" : "annotate");
  if (mode !== "annotate") vi.stubEnv("PAPERCLIP_WORKSPACE_HARVEST_ENABLED", "1");
  if (mode === "disabled") vi.stubEnv("PAPERCLIP_WORKSPACE_HARVEST_DISABLED", "1");
  const cwd = await materializeIsolatedTaskDirectory({ companyId, issueId, attemptId: "retry" });
  const filename = "draft #1.md";
  await writeFile(join(cwd, filename), "hello");
  await writeFile(join(cwd, ".private"), "skip");
  await symlink(join(cwd, filename), join(cwd, "linked"));
  await mkdir(join(cwd, "folder"));
  const issue = { id: issueId, companyId, description: "", workspaceId, cwd };
  const probe = fixture([run], [{ disposition: "done" }], [], [issue], mode === "repeat" ? [{ id: "existing" }] : [],
    ...(mode === "harvest" ? [[]] : []),
    ...(mode === "observe" ? [] : [mode === "repeat" ? [{ id: "notice" }] : []]), [], [], [], []);
  await runGapWatchTick(probe.db, logger);
  expect(probe.results).toHaveLength(0);
  const comments = probe.writes.filter(w => w.table === issueComments);
  expect(comments).toHaveLength(["observe", "repeat"].includes(mode) ? 0 : 1);
  const products = probe.writes.filter(w => w.table === issueWorkProducts);
  if (mode === "harvest") {
    expect(products).toHaveLength(1);
    expect(products[0]?.values).toEqual([expect.objectContaining({
      companyId, issueId, executionWorkspaceId: workspaceId, title: filename,
      url: pathToFileURL(join(cwd, filename)).href,
    })]);
  } else expect(products).toHaveLength(0);
});

it("does not create missing workspace directories", async () => {
  vi.stubEnv("PAPERCLIP_GAP_WATCH_MODE", "observe");
  const cwd = join(home, "instances", "fresh", "isolated-workspaces", companyId, issueId);
  const probe = fixture([run], [{ disposition: "done" }], [], [{ id: issueId, companyId, workspaceId, cwd }], [], [], [], []);
  await runGapWatchTick(probe.db, logger);
  expect(await readdir(home)).toEqual([]);
  expect(logger.warn).toHaveBeenCalledWith(expect.objectContaining({ issueId }), expect.stringContaining("workspace"));
});

it.each(["wrong-company", "shared-project", "old-attempt", "symlink"])("rejects %s workspace evidence", async scenario => {
  vi.stubEnv("PAPERCLIP_GAP_WATCH_MODE", "annotate");
  vi.stubEnv("PAPERCLIP_WORKSPACE_HARVEST_ENABLED", "1");
  const other = await materializeIsolatedTaskDirectory({ companyId: "other", issueId });
  const bound = await materializeIsolatedTaskDirectory({ companyId, issueId });
  let cwd = bound;
  if (scenario === "wrong-company") cwd = other;
  if (scenario === "shared-project") cwd = home;
  if (scenario === "symlink") {
    await rm(bound, { recursive: true });
    await symlink(other, bound);
  }
  await writeFile(join(cwd, "should-not-appear.md"), "private");
  const issue = { id: issueId, companyId, workspaceId: scenario === "old-attempt" ? "replacement" : workspaceId, cwd };
  const probe = fixture([run], [{ disposition: "done" }], [], [issue], [], [], [], [], []);
  await runGapWatchTick(probe.db, logger);
  expect(probe.writes.map(w => w.table)).toEqual([issueComments]);
  expect(probe.writes[0]?.values).toMatchObject({ metadata: { patterns: ["A"] } });
});

it.each(["observe", "annotate"])("keeps pending questions distinct from missing finishes in %s", async mode => {
  vi.stubEnv("PAPERCLIP_GAP_WATCH_MODE", mode);
  const question = { companyId, issueId, id: "pending-interaction", createdAt: new Date(0), effectiveResolverPolicy: "human_only" };
  const probe = fixture([], [], [], [], [question], ...(mode === "observe" ? [] : [[]]));
  await runGapWatchTick(probe.db, logger);
  expect(probe.results).toHaveLength(0);
  expect(probe.writes).toHaveLength(mode === "observe" ? 0 : 1);
  if (mode === "annotate") expect(probe.writes[0]?.values).toMatchObject({ body: expect.stringContaining("A human must answer."), metadata: { patterns: ["F"] } });
  expect(logger.info).toHaveBeenCalledWith(expect.objectContaining({ patternF: 1, patternA: 0 }), expect.any(String));
});

it("does not overlap a slow scan or run timers after stopping", async () => {
  vi.useFakeTimers();
  vi.stubEnv("PAPERCLIP_GAP_WATCH_MODE", "observe");
  vi.stubEnv("PAPERCLIP_GAP_WATCH_EVERY_MS", "1000");
  const probe = fixture([], [], [], []);
  let release!: (rows: never[]) => void;
  const waiting = new Promise<never[]>(resolve => { release = resolve; });
  const locked = { from: () => locked, innerJoin: () => locked, where: () => locked, orderBy: () => locked, limit: () => waiting };
  const db = { select: vi.fn().mockReturnValueOnce(locked).mockImplementation(probe.select) };
  const stop = startGapWatch(db as unknown as Db, logger);
  await vi.advanceTimersByTimeAsync(46_000);
  expect(db.select).toHaveBeenCalledTimes(1);
  stop();
  release([]);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(db.select).toHaveBeenCalledTimes(5);
  expect(vi.getTimerCount()).toBe(0);
});

it("does not write for cancelled and failed runs in observe mode", async () => {
  vi.stubEnv("PAPERCLIP_GAP_WATCH_MODE", "observe");
  const recent = { ...run, startedAt: new Date(0), finishedAt: new Date() };
  const probe = fixture([], [recent], [], [recent], [recent], [{ id: issueId, companyId, status: "blocked" }], []);
  await runGapWatchTick(probe.db, logger);
  expect(probe.writes).toHaveLength(0);
  expect(logger.info).toHaveBeenCalledWith(expect.objectContaining({ patternD: 1, patternE: 1 }), expect.any(String));
});

it("explains all completion gaps and preserves diagnostic codes in metadata", async () => {
  vi.stubEnv("PAPERCLIP_GAP_WATCH_MODE", "annotate");
  const cwd = await materializeIsolatedTaskDirectory({ companyId, issueId });
  await writeFile(join(cwd, "draft.md"), "draft");
  const issue = { id: issueId, companyId, workspaceId, cwd, description: "Decision needed: choose a date" };
  const probe = fixture([run], [{ disposition: "done" }], [], [issue], [], [], [], [], [], [], []);
  await runGapWatchTick(probe.db, logger);
  expect(probe.writes[0].values).toMatchObject({
    body: expect.stringMatching(/Missing finish confirmation.*Unregistered workspace files.*Decision requested/s),
    metadata: { patterns: ["A", "B", "C"] },
  });
});

it.each([
  ["native_turn_timeout", "Agent reached its time limit"],
  ["completion_document_rejected", "Required document could not be verified"],
  [null, "Run failed with no later result"],
])("distinguishes cancellation from failure without ruling out a retry (%s)", async (failureCause, title) => {
  vi.stubEnv("PAPERCLIP_GAP_WATCH_MODE", "annotate");
  const recent = { ...run, failureCause, startedAt: new Date(0), finishedAt: new Date(212000) };
  const issue = { id: issueId, companyId, status: "blocked" };
  const probe = fixture([], [recent], [], [issue], [], [], [recent], [recent], [issue], [], []);
  await runGapWatchTick(probe.db, logger);
  expect(probe.writes[1]?.values).toMatchObject({ body: expect.stringContaining(title!) });
  expect(probe.writes.map(w => w.values)).toMatchObject([
    { body: expect.stringContaining("Run cancelled before an agent reply"), metadata: { patterns: ["D"] } },
    { body: expect.stringMatching(/failed after 212s.*task was blocked.*retry is queued or running/s), metadata: { patterns: ["E"] } },
  ]);
});
