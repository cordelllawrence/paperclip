import { expect, it } from "vitest";
import { describeLegacyGapNotice } from "./gap-watch-notice";

const body = "**gap-watch** detected a task that stopped making progress because its run failed:\n\n- Pattern E — run `4929e50f` finished with status `failed` after 212s. The task is still `blocked` and no later run has resumed it.";

it("clarifies an old failed run without changing its stored evidence", () => {
  const comment = { authorType: "system" as const, body };
  const display = describeLegacyGapNotice(comment);
  expect(display.body).toContain("Run failed with no later result");
  expect(display.body).toMatch(/4929e50f.*212s.*blocked.*no later run had finished/);
  expect(display.body).not.toMatch(/Pattern E|has resumed/);
  expect(comment.body).toBe(body);
});

it("describes combined notices and leaves other authors and new comments alone", () => {
  const legacy = "**gap-watch** detected close-path gaps on this task:\n" +
    ["A", "B", "C", "D", "F"].map(code => `- Pattern ${code} — details`).join("\n");
  const display = describeLegacyGapNotice({ authorType: "system", body: legacy });
  expect(display.body).not.toContain("Pattern ");
  expect(display.body).toContain("Question awaiting an answer");
  const agent = { authorType: "agent" as const, body };
  expect(describeLegacyGapNotice(agent)).toBe(agent);
  expect(describeLegacyGapNotice(display)).toBe(display);
});
