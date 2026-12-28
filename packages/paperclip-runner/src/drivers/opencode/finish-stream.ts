import type { IncomingMessage } from "node:http";
import { PRP_COMPLETION_TOOL_NAME } from "../../contracts/completion-result.js";

// Observe only one OpenAI-compatible function call. Never retain a prompt or
// accumulate an unbounded argument. Ordinary field values may quote arbitrary
// examples of markup, including the malformed call itself.
class FinishArguments {
  private stack: string[] = [];
  private quoted = false;
  private escaped = false;
  private expectingKey = false;
  private key: string | undefined;
  private outside = "";
  private digits = 0;

  append(fragment: string): boolean {
    for (const c of fragment) {
      if (this.quoted) {
        if (this.escaped) this.escaped = false;
        else if (c === "\\") this.escaped = true;
        else if (c === '"') {
          this.quoted = false;
          this.key = undefined;
          this.digits = 0;
          continue;
        }
        if (this.key === undefined) continue;
        if (this.key.length >= 512) { this.key = undefined; continue; }
        this.key += c;
      } else {
        if (c === '"') {
          this.quoted = true;
          this.key = this.expectingKey ? "" : undefined;
          this.outside = "";
          this.digits = 0;
          continue;
        }
        if (c === "{" || c === "[") {
          if (this.stack.length === 64) throw Error("Skip deeply nested input");
          this.stack.push(c);
        }
        if (c === "}" || c === "]") this.stack.pop();
        if (!/\s/.test(c)) this.expectingKey = c === "{" || (c === "," && this.stack.at(-1) === "{");
        this.outside = (this.outside + c).slice(-256);
      }
      this.digits = /[0-9]/.test(c) ? this.digits + 1 : 0;
      if (this.digits !== 128) continue;
      // A misplaced closing tag outside JSON, or a missing key quote like
      // "artifactRef: null}]</parameter></function></tool_call> 123...
      const tail = this.key ?? this.outside;
      if (/<\/tool_call>\s*\d{128}$/.test(tail) &&
          (this.key === undefined || /^\w+\s*:\s*null\s*[}\]]+\s*<\/parameter>/.test(this.key))) return true;
    }
    return false;
  }
}

export async function* guardFinishStream(upstream: IncomingMessage, onCutoff: () => void) {
  const args = new FinishArguments();
  let pending = "";
  let watching = true;
  let named = false;
  for await (const chunk of upstream) {
    if (!watching) { yield chunk; continue; }
    let start = 0;
    for (;;) {
      const end = chunk.indexOf(10, start);
      const part = chunk.subarray(start, end < 0 ? chunk.length : end);
      if (pending.length + part.length > 65536) { watching = false; break; }
      pending += part.toString("latin1");
      if (end < 0) break;
      start = end + 1;
      const line = pending.trim();
      pending = "";
      if (!line.startsWith("data:")) continue;
      try {
        const data = JSON.parse(line.slice(5));
        if (data.choices?.length !== 1) { watching = false; break; }
        const calls = data.choices[0].delta?.tool_calls;
        if (!calls) continue;
        if (calls.length !== 1 || calls[0].index !== 0) { watching = false; break; }
        const fn = calls[0].function;
        if (fn?.name) {
          if (named || fn.name !== PRP_COMPLETION_TOOL_NAME) { watching = false; break; }
          named = true;
        }
        if (!named || typeof fn?.arguments !== "string") continue;
        if (!args.append(fn.arguments)) continue;
      } catch { watching = false; break; }

      // Preserve the malformed input for OpenCode's invalid-call recovery.
      // End only the stream. Never synthesize a successful tool result.
      upstream.destroy();
      onCutoff();
      yield chunk.subarray(0, start);
      yield Buffer.from("\r\ndata: [DONE]\n\n");
      return;
    }
    yield chunk;
  }
}
