// Cancelled work requires an explicit status change, even with an agent assigned.
export function shouldImplicitlyReopenComment(status: string | undefined, assigneeValue: string) {
  return (status === "done" || status === "blocked") && assigneeValue.startsWith("agent:");
}
