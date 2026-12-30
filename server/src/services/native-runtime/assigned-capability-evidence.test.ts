import { expect, it } from "vitest";
import { AssignedCapabilityEvidence } from "./assigned-capability-evidence.js";

const question = { question: "Given web search limitations, what alternatives can we use?" };
const block = { owner: "external", reasonCode: "environment_unavailable" };
const action = { name: "search", direct: "app_search" };

it("distinguishes no discovery, a miss, an incomplete page and an empty authorized catalog", () => {
  const ledger = new AssignedCapabilityEvidence();
  expect(ledger.snapshot()).toBeUndefined();
  ledger.discoveryFailed();
  expect(ledger.snapshot()?.discovery).toBe("failed");
  ledger.discover([], false, false);
  expect(ledger.snapshot()?.discovery).toBe("no_match");
  ledger.discover([], true, true);
  expect(ledger.snapshot()?.discovery).toBe("more_pages");
  ledger.discover([], false, true);
  expect(ledger.snapshot()?.discovery).toBe("empty_catalog");
  ledger.offer(["app_search"]);
  expect(ledger.snapshot()?.actions[0]?.state).toBe("undiscovered");
  expect(ledger.correction(question)).toBeUndefined();
});

it.each(["question", "block"])("gives one bounded correction per authority via %s", path => {
  const ledger = new AssignedCapabilityEvidence();
  ledger.offer(["app_extract", "app_search"]);
  ledger.start("app_extract")!("success");
  ledger.discover([action], false, false);
  expect(ledger.snapshot()?.actions.find(a => a.name === "app_search")?.state).toBe("discovered_unused");
  expect(ledger.correction({ question: "Service unavailable. Can you approve access?" })).toBeUndefined();
  expect(ledger.correction({ question: "Which audience should I use?" })).toBeUndefined();
  expect(ledger.correction({ ...block, owner: "user" })).toBeUndefined();
  expect(ledger.correction({ ...block, reasonCode: "permission_denied" })).toBeUndefined();
  expect(ledger.correction(path === "question" ? question : block)).toContain("untried");
  expect(ledger.correction(question)).toBeUndefined();
  expect(ledger.correction(block)).toBeUndefined();
  expect(new AssignedCapabilityEvidence().correction(block)).toBeUndefined();
});

it("keeps explicit unavailability, restrictions, failed attempts and success distinct across rediscovery", () => {
  const ledger = new AssignedCapabilityEvidence();
  ledger.discover([action], false, false);
  expect(ledger.start("invented")).toBeUndefined();
  ledger.start("app_search")!("restricted", "run_tool_unavailable");
  expect(ledger.snapshot()?.actions[0]?.state).toBe("unavailable");
  ledger.start("app_search")!("restricted");
  expect(ledger.snapshot()?.actions[0]?.state).toBe("restricted");
  ledger.start("app_search")!("error", "tool_error");
  ledger.discover([action], false, false);
  expect(ledger.snapshot()?.actions[0]?.state).toBe("attempt_failed");
  expect(ledger.correction(block)).toBeUndefined();
  const first = ledger.start("app_search")!;
  expect(ledger.snapshot()?.actions[0]?.state).toBe("pending");
  ledger.start("app_search")!("success");
  first("error");
  expect(ledger.snapshot()?.actions).toEqual([{ name: "app_search", state: "succeeded", attempts: 5 }]);
});
