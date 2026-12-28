// Match only the controller response for the current turn. A copied tool
// transcript cannot grant acceptance or select a different document.
export function acceptedDocumentFeedback(feedback: string): string | undefined {
  let text: unknown = feedback;
  try {
    const result = JSON.parse(feedback);
    if (result?.success !== true) return;
    text = result.contentItems?.[0]?.text;
  } catch { /* Some controllers return plain text. */ }
  return typeof text === "string"
    && text.startsWith("Completion report accepted. Stop calling tools. Give the requested final response now.")
    ? text : undefined;
}

export function compactAcceptedDocument(payload: Record<string, unknown>, live: string) {
  const messages = payload.messages;
  if (!Array.isArray(messages) || messages.length < 8 || messages[0]?.role !== "system"
    || messages[1]?.role !== "user") return;
  const [write, saved, finish, receipt] = messages.slice(-4);
  const paired = (index: number, name: string) => {
    const assistant = messages[index];
    const tool = messages[index + 1];
    const call = assistant?.tool_calls?.[0];
    return assistant?.role === "assistant" && assistant.tool_calls?.length === 1
      && call?.function?.name === name && tool?.role === "tool"
      && typeof call.id === "string" && call.id && call.id === tool.tool_call_id;
  };
  try {
    if (!paired(messages.length - 4, "paperclip_write_document") || !paired(messages.length - 2, "paperclip_finish")) return;
    const brief = JSON.parse(messages[1].content);
    const id = brief.task?.identifier;
    const prefix = typeof id === "string" && /^([A-Z][A-Z0-9]*)-[1-9]\d*$/.exec(id)?.[1];
    if (!prefix || brief.schema !== "paperclip.native-model-envelope.v3" || brief.task?.workMode !== "standard") return;
    const response = JSON.parse(receipt.content);
    const report = JSON.parse(finish.tool_calls[0].function.arguments);
    const result = JSON.parse(JSON.parse(saved.content).text);
    const doc = result.document;
    if (response.accepted !== true || acceptedDocumentFeedback(response.feedback) !== live
      || report.reportedWorkDisposition !== "done" || report.completionClaim?.objectiveSatisfied !== true
      || report.completionClaim?.remainingWork?.length !== 0 || result.disposition !== "applied"
      || doc?.sourceTrust != null || typeof doc?.body !== "string" || !doc.body.trim()
      || typeof doc.key !== "string" || !/^[a-z0-9_-]+$/i.test(doc.key)
      || !live.includes(`/${prefix}/issues/${id}#document-${doc.key})`)) return;
    const prior = messages.slice(0, -4);
    if (prior.some(m => !["system", "user", "assistant", "tool"].includes(m.role)
      || (m.role === "assistant" && m.tool_calls?.some((call: { function?: { name?: string } }) =>
        ["paperclip_write_document", "paperclip_write_task_document", "paperclip_register_deliverable"].includes(call.function?.name ?? ""))))) return;
    const instructions = prior.filter(m => m.role === "system" || m.role === "user");
    const withoutReasoning = ({ reasoning_content, ...message }: Record<string, unknown>) => message;
    payload.messages = [...instructions, withoutReasoning(write), saved, withoutReasoning(finish), receipt];
    delete payload.tools;
    delete payload.tool_choice;
    delete payload.parallel_tool_calls;
  } catch { /* Preserve full context on partial receipts or unknown schemas. */ }
}
