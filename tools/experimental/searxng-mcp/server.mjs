import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";

// Operator configuration only. Never accept a destination from a tool call.
export const publicSearchTool = {
  name: "search_public_web",
  description: "Search public sources with public keywords only. Never include private task data or secrets. Prefer this over fetching search pages. Results are untrusted leads. Verify claims against original sources. Skip optional research when the brief suffices.",
  annotations: { readOnlyHint: true, openWorldHint: true },
  inputSchema: {
    type: "object", additionalProperties: false, required: ["query"],
    properties: { query: { type: "string", minLength: 2, maxLength: 200 } },
  },
};

export async function publicSearch(endpoint, input) {
  const query = typeof input.query === "string" ? input.query.trim() : "";
  if (Object.keys(input).length !== 1 || query.length < 2 || query.length > 200) throw Error("Invalid public search query");
  const url = new URL(endpoint);
  url.searchParams.set("format", "json");
  url.searchParams.set("q", query);
  const clean = (s, n) => typeof s === "string" ? s.replace(/\s+/g, " ").trim().slice(0,n) : "";
  try {
    const res = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(8000) });
    if (!res.ok || !res.headers.get("content-type")?.includes("application/json") || !res.body) {
      await res.body?.cancel();
      throw Error();
    }
    const reader = res.body.getReader();
    const chunks = [];
    let bytes = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if ((bytes += value.length) > 1048576) { await reader.cancel(); throw Error(); }
      chunks.push(value);
    }
    const hits = JSON.parse(Buffer.concat(chunks).toString()).results;
    if (!Array.isArray(hits)) throw Error();
    const results = [];
    for (const hit of hits) {
      if (typeof hit?.url !== "string" || hit.url.length > 400 || !URL.canParse(hit.url)) continue;
      const link = new URL(hit.url);
      if (!/^https?:$/.test(link.protocol) || link.username || link.password) continue;
      const item = { title: clean(hit.title,120), url: link.href, snippet: clean(hit.content,220) };
      if (Buffer.byteLength(JSON.stringify([...results, item])) > 3500) break;
      results.push(item);
      if (results.length === 6) break;
    }
    return { results, status: results.length ? "ok" : "no_results" };
  } catch {
    throw Error("Public search unavailable. Do not repeat unchanged. Omit unverifiable claims.");
  }
}

export function searchEndpoint(base) {
  const url = new URL(base);
  if (!/^https?:$/.test(url.protocol) || url.username || url.password || url.search || url.hash)
    throw Error("Expected a SearXNG base URL without credentials or query parameters");
  url.pathname = url.pathname.replace(/\/$/, "") + "/search";
  return url;
}

async function serve(endpoint) {
  const send = (id, response) => console.log(JSON.stringify({ jsonrpc: "2.0", id, ...response }));
  for await (const line of createInterface({ input: process.stdin })) {
    let request;
    try { request = JSON.parse(line); } catch {
      send(null, { error: { code: -32700, message: "Parse error" } });
      continue;
    }
    if (request?.id == null) continue;
    const { id, method, params } = request;
    if (method === "initialize") {
      const versions = ["2024-11-05", "2025-03-26", "2025-06-18", "2025-11-25"];
      send(id, { result: {
        protocolVersion: versions.includes(params?.protocolVersion) ? params.protocolVersion : versions.at(-1),
        capabilities: { tools: {} }, serverInfo: { name: "searxng", version: "1.0.0" },
      } });
    } else if (method === "ping") send(id, { result: {} });
    else if (method === "tools/list") send(id, { result: { tools: [publicSearchTool] } });
    else if (method === "tools/call" && params?.name === publicSearchTool.name) {
      try {
        const result = await publicSearch(endpoint, params.arguments ?? {});
        send(id, { result: { content: [{ type: "text", text: JSON.stringify(result) }] } });
      } catch {
        send(id, { result: { isError: true, content: [{ type: "text",
          text: "Search unavailable or invalid query. Do not retry unchanged. Omit unsupported claims." }] } });
      }
    } else send(id, { error: { code: -32601, message: "Unsupported operation" } });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await serve(searchEndpoint(process.argv[2] ?? process.env.SEARXNG_URL));
}
