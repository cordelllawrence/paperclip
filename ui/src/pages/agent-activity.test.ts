import { expect, it } from "vitest";
import { rosterActivity } from "./agent-activity";

it("distinguishes reserved workers after loading live runs", () => {
  expect(rosterActivity("running", false, 1)).toBe("waiting");
  expect(rosterActivity("running", true, 1)).toBe("running");
  expect(rosterActivity("running", false, undefined)).toBe("running");
  expect(rosterActivity("running", false, 50)).toBe("running");
  for (const status of ["paused", "idle", "error"]) expect(rosterActivity(status, false, 1)).toBe(status);
});
