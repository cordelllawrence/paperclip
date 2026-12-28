import { expect, it } from "vitest";
import { shouldImplicitlyReopenComment } from "./comment-reopen";

it.each(["cancelled", "todo", "in_progress", undefined])("leaves %s unchanged on comment", status => {
  expect(shouldImplicitlyReopenComment(status, "agent:writer")).toBe(false);
});

it.each(["done", "blocked"])("retains agent follow-ups on %s", status => {
  expect(shouldImplicitlyReopenComment(status, "agent:writer")).toBe(true);
  expect(shouldImplicitlyReopenComment(status, "user:board")).toBe(false);
});
