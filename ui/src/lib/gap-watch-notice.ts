import type { IssueComment } from "@paperclipai/shared";

const labels: Record<string, string> = {
  A: "Missing finish confirmation",
  B: "Unregistered workspace files",
  C: "Decision requested without a recorded question",
  D: "Run cancelled before an agent reply",
  E: "Run failed with no later result",
  F: "Question awaiting an answer",
};

// Older system comments predate source metadata. Leave the stored audit record intact.
export function describeLegacyGapNotice<T extends Pick<IssueComment, "authorType" | "body">>(comment: T): T {
  if (comment.authorType !== "system" || !comment.body.startsWith("**gap-watch** detected ")) return comment;
  const body = comment.body
    .replace(/^- Pattern ([A-F]) — /gm, (_, code: string) => `- **${labels[code]}** — `)
    .replace("detected close-path gaps on this task:", "· Review the reported completion")
    .replace("detected a task that stopped making progress because its run failed:", "· Review the failed run")
    .replace("The task is still", "At the time of this check, the task was")
    .replace("and no later run has resumed it.", "and no later run had finished.")
    .replace("detected a stale question blocking this task:", "· Review the pending question")
    .replace("**0 agentMessage items** delivered", "no recorded agent reply");
  return body === comment.body ? comment : { ...comment, body };
}
