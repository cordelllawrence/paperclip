// Keep Runner independent of the server SDK. The server verifies structural
// compatibility with DecisionRequest and DecisionAnswer at its call site.
type Question = { instructions: string } & (
  | { type: "boolean" }
  | { type: "choice"; criteria: Record<string, string> }
  | { type: "score"; criteria: string[] }
);
type Answer = { type: "boolean"; probability: number } | { type: "choice"; choice: string } | { type: "score"; score: number };

export async function runSystemOne(
  provider: { url: string; model: string; timeoutMs: number },
  request: { state: unknown; questions: Record<string, Question> },
  send = fetch,
  onUsage?: (inputTokens: unknown, outputTokens: unknown) => void,
): Promise<Record<string, Answer> | null> {
  try {
    const url = new URL(provider.url);
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash
      || !provider.model.trim() || !Number.isInteger(provider.timeoutMs) || provider.timeoutMs < 200 || provider.timeoutMs > 5000) return null;
    const entries = Object.entries(request.questions);
    if (!entries.length || entries.length > 20 || entries.some(([, q]) => q.type === "score" && q.criteria.length > 10)) return null;
    const questions = Object.fromEntries(entries.map(([name, q]) => [name, q.type === "boolean" ? { ...q, type: "noul" } : q]));
    const body = JSON.stringify({ model: provider.model,
      state: typeof request.state === "string" ? request.state : JSON.stringify(request.state), questions });
    if (Buffer.byteLength(body) > 32_000) return null;
    const response = await send(url.href, { method: "POST", redirect: "error", signal: AbortSignal.timeout(provider.timeoutMs),
      headers: { "content-type": "application/json" }, body });
    if (!response.ok) return null;
    const result = await response.json() as { usage?: { input_tokens?: unknown; output_tokens?: unknown }; answers?: Record<string, { type?: string; choice?: string; noul?: number; score?: number }> };
    onUsage?.(result?.usage?.input_tokens, result?.usage?.output_tokens);
    const answers: Record<string, Answer> = Object.create(null);
    for (const [name, q] of entries) {
      const answer = result?.answers?.[name];
      if (q.type === "choice" && answer?.type === "choice" && typeof answer.choice === "string"
        && Object.hasOwn(q.criteria, answer.choice)) answers[name] = { type: "choice", choice: answer.choice };
      else if (q.type === "boolean" && answer?.type === "noul" && typeof answer.noul === "number"
        && answer.noul >= 0 && answer.noul <= 1) answers[name] = { type: "boolean", probability: answer.noul };
      else if (q.type === "score" && answer?.type === "score" && typeof answer.score === "number"
        && answer.score >= 0 && answer.score <= q.criteria.length - 1) answers[name] = { type: "score", score: answer.score };
      else return null;
    }
    return answers;
  } catch { return null; }
}
