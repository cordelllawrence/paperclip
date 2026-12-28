import { expect, it } from "vitest";
import { turnProgress } from "./turn-progress.js";

const receipt = { name: "paperclip_read_task_document", status: "completed",
  output: JSON.stringify({ text: JSON.stringify({ data: { latestRevisionId: "rev1" } }) }) };

it("allows one recent revision a bounded extension, even with further saves", () => {
  const progress = turnProgress(600_000, 300_000);
  progress.record(receipt, 550_000);
  expect(progress.extend(600_000)).toBe(150_000);
  progress.record({ ...receipt, name: "write_document", output: '{"document":{"latestRevisionId":"rev2"}}' }, 720_000);
  expect(progress.extend(750_000)).toBe(0);
});

it("does not reward stale, duplicate, failed, malformed or unrelated receipts", () => {
  const progress = turnProgress(600_000, 60_000);
  progress.record(receipt, 1);
  progress.record(receipt, 599_000);
  for (const change of [
    { output: '{"success":false,"latestRevisionId":"rev2"}' }, { output: "truncated" },
    { output: '{"text":"{}", "latestRevisionId":"rev2"}' },
    { status: "failed", output: '{"latestRevisionId":"rev3"}' },
    { name: "webfetch", output: '{"latestRevisionId":"rev4"}' },
  ]) progress.record({ ...receipt, ...change }, 599_000);
  expect(progress.extend(600_000)).toBe(0);
});

it("preserves disabled, unlimited and invalid settings", () => {
  for (const progress of [turnProgress(600_000), turnProgress(0, 30_000), turnProgress(10, NaN)]) {
    progress.record(receipt, 1);
    expect(progress.extend(2)).toBe(0);
  }
});
