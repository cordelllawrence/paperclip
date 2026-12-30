import { createServer } from "node:http";
import { expect, it } from "vitest";
import { configuredEnvironmentProjection } from "../../configured-environment.js";
import { startOpenCodeProviderProxy } from "./provider-proxy.js";

const frame = (args: string, name?: string, index = 0) =>
  "data: " + JSON.stringify({ choices: [{ index: 0, delta: {
    tool_calls: [{ index, function: { name, arguments: args } }],
  } }] }) + "\r\n\r\n";
const prefix = '{"verification":[{"status":"passed","artifactRef: null}]</parameter> </function></tool_call> ';
const done = "data: [DONE]\n\n";
const digits = "1234567890".repeat(40);

it("cuts off runaway finish arguments, keeps the call invalid and allows a clean next request", async () => {
  const bad = frame(prefix.slice(0, 40), "paperclip_finish") + frame(prefix.slice(40)) + frame(digits);
  const good = frame(JSON.stringify({ summary: prefix + digits, verification: [{ status: "passed" }] }), "paperclip_finish");
  const descriptions: string[] = [];
  let cutoffs = 0;
  const streams = [bad, good, frame(prefix + digits, "write_document"),
    frame(prefix, "paperclip_finish") + frame(digits, undefined, 1),
    frame('{"summary":"' + digits + '"}', "paperclip_finish"),
    frame(JSON.stringify({ summary: "</tool_call> " + digits }), "paperclip_finish"),
    frame(prefix + digits.slice(0, 127), "paperclip_finish")];
  const sent = [...streams];
  const late = frame("LATE");
  let cancelled = false;
  const upstream = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    descriptions.push(JSON.parse(body).tools[0].function.description);
    res.writeHead(200, { "content-type": "text/event-stream" });
    const stream = streams.shift()!;
    res.write(stream.slice(0, 21));
    res.write(stream.slice(21));
    if (streams.length === sent.length - 1) {
      const timer = setTimeout(() => res.end(late + done), 1000);
      res.on("close", () => { clearTimeout(timer); cancelled = !res.writableEnded; });
    } else res.end(done);
  });
  await new Promise<void>(resolve => upstream.listen(0, "127.0.0.1", resolve));
  const address = upstream.address();
  if (!address || typeof address === "string") throw Error("fixture has no port");
  const baseUrl = "http://127.0.0.1:" + address.port + "/v1";
  const model = "fixture";
  const proxy = await startOpenCodeProviderProxy({
    protocol: "openai_compatible_gateway", baseUrl, localBasePath: "/v1", key: "", configurableReasoning: true,
  }, model, configuredEnvironmentProjection({ PAPERCLIP_OPENCODE_MODEL_PROFILE: JSON.stringify({ baseUrl, model }) }), undefined, [], {
    current: () => ({ revision: String(streams.length), criteria: [{ id: "criterion-" + streams.length }] }),
    onCutoff: () => { cutoffs++; },
  });
  try {
    for (const stream of sent) {
      const response = await fetch(proxy.baseURL + "/chat/completions", {
        method: "POST", headers: { Authorization: "Bearer " + proxy.token, "Content-Type": "application/json" },
        body: JSON.stringify({ model, messages: [], stream: true, tools: [{ type: "function", function: { name: "paperclip_finish", description: "Finish" } }] }),
      });
      expect(await response.text()).toBe(stream + done);
    }
    expect(cutoffs).toBe(1);
    expect(descriptions[0]).toContain('["criterion-' + sent.length + '"]');
    expect(descriptions.at(-1)).toContain('contractRevision "1"');
    expect(descriptions.at(-1)).toContain('["criterion-1"]');
    expect(cancelled).toBe(true);
    expect(proxy.traffic.evidence().providerInflightResponses).toBe(0);
  } finally {
    await proxy.close();
    upstream.closeAllConnections();
    upstream.close();
  }
});

it("interrupts looping question arguments across fragments and preserves real questions", async () => {
  const name = "paperclip_request_human_input";
  const broken = `{"payload":{"version":1,"questionSet':{'schema':'paperclip.question_set.v1','title':'${"x".repeat(700)}'}`;
  const loops = ["# end of payload object  ", "</function>  ", "</tool_call></function>"];
  const bad = loops.map(loop => frame(broken, name)
    + [...loop.repeat(loop.startsWith("</tool_call>") ? 6 : 12).trimEnd()].map(c => frame(c)).join(""));
  const quoted = JSON.stringify({ payload: { questionSet: { questions: [
    { prompt: 'An escaped quote " and markup: ' + loops.map(s => s.repeat(80)).join("") },
  ] } } });
  const good = [
    frame(quoted, name),
    frame(broken, name) + frame(loops[0]!.repeat(11)),
    frame(broken, name) + frame(loops[1]!.repeat(20), undefined, 1),
    frame(broken + loops[1]!.repeat(20), "write_document"),
    frame(JSON.stringify({ prompt: "Choose an audience" }), name),
  ];
  const sent = [...bad, ...good];
  const reasons: string[] = [];
  let next = 0;
  let cancelled = 0;
  const upstream = createServer((req, res) => {
    req.resume();
    const index = next++;
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write(sent[index]!.slice(0, 17));
    res.write(sent[index]!.slice(17));
    if (index >= bad.length) return res.end(done);
    const timer = setTimeout(() => res.end(frame("LATE") + done), 1500);
    res.on("close", () => { clearTimeout(timer); if (!res.writableEnded) cancelled++; });
  });
  await new Promise<void>(resolve => upstream.listen(0, "127.0.0.1", resolve));
  const address = upstream.address();
  if (!address || typeof address === "string") throw Error("fixture has no port");
  const baseUrl = "http://127.0.0.1:" + address.port + "/v1";
  const model = "fixture";
  const proxy = await startOpenCodeProviderProxy({
    protocol: "openai_compatible_gateway", baseUrl, localBasePath: "/v1", key: "", configurableReasoning: true,
  }, model, configuredEnvironmentProjection({ PAPERCLIP_OPENCODE_MODEL_PROFILE: JSON.stringify({ baseUrl, model }) }), undefined, [], {
    current: () => undefined, onCutoff: reason => reasons.push(reason),
  });
  try {
    for (const stream of sent) {
      const response = await fetch(proxy.baseURL + "/chat/completions", {
        method: "POST", headers: { Authorization: "Bearer " + proxy.token, "Content-Type": "application/json" },
        body: JSON.stringify({ model, messages: [], stream: true, tools: [{ type: "function", function: { name } }] }),
      });
      expect(await response.text()).toBe(stream + done);
    }
    expect(reasons).toEqual(bad.map(() => "question_argument_loop"));
    expect(cancelled).toBe(bad.length);
    expect(proxy.traffic.evidence().providerInflightResponses).toBe(0);
  } finally {
    await proxy.close();
    upstream.closeAllConnections();
    upstream.close();
  }
});
