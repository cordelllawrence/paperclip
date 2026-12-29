import { expect, it } from "vitest";
import { openCodeRestrictions } from "./opencode-restrictions.js";

it("narrows built-ins without disabling assigned tools", () => {
  expect(openCodeRestrictions("No webfetch, shell, delegation, publishing, or contacting anyone.")).toEqual({
    PAPERCLIP_NO_WEBFETCH: "1", PAPERCLIP_NO_SHELL: "1", PAPERCLIP_NO_SUBAGENTS: "1",
  });
});

it("handles individual restrictions, conjunctions and mixed case", () => {
  expect(openCodeRestrictions("Do not use the Bash or web fetch.")).toEqual({
    PAPERCLIP_NO_SHELL: "1", PAPERCLIP_NO_WEBFETCH: "1",
  });
  expect(openCodeRestrictions("Do not delegate.")).toEqual({ PAPERCLIP_NO_SUBAGENTS: "1" });
  expect(openCodeRestrictions("Without OpenCode subagents")).toEqual({ PAPERCLIP_NO_SUBAGENTS: "1" });
});

it("stops at unrelated words or a new instruction", () => {
  expect(openCodeRestrictions("No shellfish. Use webfetch.")).toEqual({});
  expect(openCodeRestrictions("Avoid shell, use webfetch and delegation.")).toEqual({ PAPERCLIP_NO_SHELL: "1" });
});
