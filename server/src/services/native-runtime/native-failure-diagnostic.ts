import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { heartbeatRunEvents, type Db } from "@paperclipai/db";

// Explanatory only. Never authorize a retry or change the recovery owner from
// provider text. Keep the internal disposition and original stderr intact.
export async function nativeFailureDiagnostic(db: Db, companyId: string, runId: string, message: string) {
  const timeout = /^native session timed out after (\d+)ms$/.exec(message);
  if (timeout) return {
    failureCause: "native_turn_timeout",
    summary: `The agent reached its turn time limit (${Number(timeout[1]) / 1000}s).`,
    action: "Check the last successful action and any saved work before resuming.",
  };
  if (!message.includes("native_finalization_missing") &&
      !message.includes("opencode_repeated_document_rejection") &&
      !message.includes("Completion was rejected three times for the same document requirement")) return null;
  // Never diagnose a stale rejection after a subsequent tool action or repair.
  const [last] = await db.select({
    tool: sql<string>`${heartbeatRunEvents.payload} #>> '{prpEvent,payload,name}'`,
    output: sql<string>`${heartbeatRunEvents.payload} #>> '{prpEvent,payload,output}'`,
    event: heartbeatRunEvents.eventType,
  }).from(heartbeatRunEvents).where(and(
    eq(heartbeatRunEvents.companyId, companyId), eq(heartbeatRunEvents.runId, runId),
    inArray(heartbeatRunEvents.eventType, ["tool.execution.completed", "tool.execution.started", "tool.execution.failed"]),
  )).orderBy(desc(heartbeatRunEvents.seq)).limit(1);
  if (!last || last.event !== "tool.execution.completed" || !["finish", "paperclip_finish"].includes(last.tool)) return null;
  try {
    const result = JSON.parse(last.output);
    if (result?.success !== false || !Array.isArray(result.contentItems)) return null;
    const denied = result.contentItems.some((item: { text?: unknown }) => typeof item?.text === "string" &&
      /^(?:The assignee must save a nonempty task document|A document write failed or its current revision could not be verified|Verify the requested sibling edit)/.test(item.text));
    if (!denied) return null;
    return {
      failureCause: "completion_document_rejected",
      summary: "Paperclip rejected completion because it could not verify a required document.",
      action: "Compare the required output with the saved document key, author and latest revision before retrying.",
    };
  } catch { return null; }
}
