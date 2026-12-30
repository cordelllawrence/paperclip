import { createServer as createHttpServer } from "node:http";
import { resolveOpenCodeProviderRoute } from "./provider-proxy.js";
import { describe, expect, it, vi } from "vitest";
import { openCodeServerDriverInternals } from "./opencode-server-driver.js";

const { startOpenCodeProviderProxy } = openCodeServerDriverInternals;

describe("OpenCode provider proxy traffic", () => {
  it("uses the host registry only when the agent did not supply one", () => {
    const registry = JSON.stringify({ local: { baseUrl: "http://localhost:8080/v1" } });
    vi.stubEnv("PAPERCLIP_LOCAL_PROVIDERS", registry);
    try {
      expect(resolveOpenCodeProviderRoute("local", undefined, {})?.baseUrl).toBe("http://localhost:8080/v1");
      expect(resolveOpenCodeProviderRoute("local", undefined, { PAPERCLIP_LOCAL_PROVIDERS: "{}" })).toBeNull();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("counts finished and still-streaming model responses", async () => {
    const frame = 'data: {"choices":[{"delta":{"content":"x"}}]}\n\n';
    let heldResponseWritten!: () => void;
    const heldWritten = new Promise<void>(resolve => { heldResponseWritten = resolve; });
    // One response finishes; the other keeps streaming, like the response a killed OpenCode was reading.
    const upstream = createHttpServer((request, response) => {
      void (async () => {
        const chunks: Buffer[] = [];
        for await (const chunk of request) chunks.push(Buffer.from(chunk));
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { messages: Array<{ content: string }> };
        response.writeHead(200, { "content-type": "text/event-stream" });
        if (body.messages[0]?.content === "hold") {
          response.write(frame.repeat(3), () => heldResponseWritten());
          return;
        }
        response.end(`${frame}data: [DONE]\n\n`);
      })().catch(() => response.destroy());
    });
    await new Promise<void>(resolve => upstream.listen(0, "127.0.0.1", resolve));
    const address = upstream.address();
    if (!address || typeof address === "string") throw new Error("Missing fixture address");
    const proxy = await startOpenCodeProviderProxy(
      { protocol: "openai_compatible_gateway", baseUrl: `http://127.0.0.1:${address.port}/v1`, key: "", localBasePath: "/v1" },
      "team/model",
      {},
    );
    const request = (content: string) => {
      const body = JSON.stringify({ model: "team/model", stream: true, messages: [{ role: "user", content }] });
      return { body, response: fetch(`${proxy.baseURL}/chat/completions`, {
        method: "POST", headers: { Authorization: `Bearer ${proxy.token}`, "Content-Type": "application/json" }, body,
      }) };
    };
    try {
      expect(proxy.traffic.evidence()).toMatchObject({ providerRequests: 0, providerInflightResponses: 0 });
      const finished = request("finish");
      await (await finished.response).text();
      const held = request("hold");
      const heldResponse = await held.response;
      const reader = heldResponse.body!.getReader();
      await heldWritten;
      let received = 0;
      while (received < frame.length * 3) received += (await reader.read()).value?.length ?? 0;
      const requestBytes = Buffer.byteLength(finished.body) + Buffer.byteLength(held.body);
      const responseBytes = frame.length + "data: [DONE]\n\n".length + frame.length * 3;
      expect(proxy.traffic.evidence()).toEqual({
        providerRequests: 2,
        providerResponsesCompleted: 1,
        providerResponsesInterrupted: 0,
        providerRequestBytes: requestBytes,
        providerResponseBytes: responseBytes,
        providerInflightResponses: 1,
        providerInflightResponseBytes: frame.length * 3,
        providerInflightMs: expect.any(Number),
      });
      // OpenCode dies while it reads: its connection closes, the proxy ends the
      // response, and the counts must still show that response.
      await reader.cancel();
      for (let attempt = 0; proxy.traffic.evidence().providerResponsesInterrupted === 0; attempt++) {
        if (attempt > 200) throw new Error("The proxy did not end the interrupted response");
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      expect(proxy.traffic.evidence()).toEqual({
        providerRequests: 2,
        providerResponsesCompleted: 1,
        providerResponsesInterrupted: 1,
        providerRequestBytes: requestBytes,
        providerResponseBytes: responseBytes,
        providerInflightResponses: 0,
        providerInterruptedResponseBytes: frame.length * 3,
        providerInterruptedMs: expect.any(Number),
      });
    } finally {
      await proxy.close();
      await new Promise<void>(resolve => { upstream.close(() => resolve()); upstream.closeAllConnections(); });
    }
  });

  it("does not count a request the proxy rejects before calling the provider", async () => {
    const proxy = await startOpenCodeProviderProxy(
      { protocol: "openai_compatible_gateway", baseUrl: "http://127.0.0.1:9/v1", key: "", localBasePath: "/v1" },
      "team/model",
      {},
    );
    try {
      const response = await fetch(`${proxy.baseURL}/chat/completions`, {
        method: "POST", headers: { Authorization: `Bearer ${proxy.token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ model: "another/model", messages: [] }),
      });
      expect(response.status).toBe(400);
      expect(proxy.traffic.evidence()).toMatchObject({ providerRequests: 0, providerRequestBytes: 0 });
    } finally {
      await proxy.close();
    }
  });
});

it("offers only final text after an accepted blocker and restores tools on the next turn", async () => {
  const received: unknown[] = [];
  const upstream = createHttpServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    received.push(JSON.parse(body));
    res.end("{}");
  });
  await new Promise<void>(resolve => upstream.listen(0,"127.0.0.1",resolve));
  const addr = upstream.address();
  if (!addr || typeof addr === "string") throw Error("Missing port");
  let blocked = false;
  const proxy = await startOpenCodeProviderProxy({
    protocol: "openai_compatible_gateway", baseUrl: "http://127.0.0.1:" + addr.port + "/v1",
    key: "", localBasePath: "/v1",
  }, "fixture", {}, undefined, [], {current: () => undefined, reportAccepted: () => blocked});
  const messages = [{role:"user", content:"work"}];
  const request = {model:"fixture", messages, tools:[{type:"function",function:{name:"glob"}}],
    tool_choice:"auto", parallel_tool_calls:true};
  try {
    for (blocked of [false, true, false]) {
      const response = await fetch(proxy.baseURL+"/chat/completions", {
        method:"POST", headers:{Authorization:"Bearer "+proxy.token,"Content-Type":"application/json"},
        body:JSON.stringify(request),
      });
      await response.text();
    }
    expect(received).toEqual([request, {model:"fixture", messages}, request]);
  } finally { await proxy.close(); upstream.closeAllConnections(); upstream.close(); }
});

it("guides capability discovery on the wire only while the assigned catalog is present", async () => {
  const received: unknown[] = [];
  const upstream = createHttpServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    received.push(JSON.parse(body));
    res.end("{}");
  });
  await new Promise<void>(resolve => upstream.listen(0, "127.0.0.1", resolve));
  const addr = upstream.address();
  if (!addr || typeof addr === "string") throw Error("Missing port");
  const proxy = await startOpenCodeProviderProxy({
    protocol: "openai_compatible_gateway", baseUrl: "http://127.0.0.1:" + addr.port + "/v1",
    key: "", localBasePath: "/v1",
  }, "fixture", { PAPERCLIP_LIMIT_EXPLORATION: "1" });
  const messages = [{ role: "user", content: "work" }];
  const tools = ["paperclip_block", "paperclip_search_assigned_tools", "paperclip_call_assigned_tool"]
    .map(name => ({ type: "function", function: { name, description: "UNTRUSTED", parameters: { required: ["name", "ref", "arguments"] } } }));
  try {
    for (const catalog of [tools, tools.slice(0, 1)]) {
      const response = await fetch(proxy.baseURL + "/chat/completions", {
        method: "POST", headers: { Authorization: "Bearer " + proxy.token, "Content-Type": "application/json" },
        body: JSON.stringify({ model: "fixture", messages, tools: catalog }),
      });
      await response.text();
    }
    expect(received).toEqual([
      { model: "fixture", messages: [{ role: "system", content: expect.stringMatching(/^(?!.*UNTRUSTED).*paperclip_search_assigned_tools.*exact ref/) }, ...messages], tools },
      { model: "fixture", messages, tools: tools.slice(0, 1) },
    ]);
  } finally { await proxy.close(); upstream.closeAllConnections(); upstream.close(); }
});
