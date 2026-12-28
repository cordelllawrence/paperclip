import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { publicSearch, searchEndpoint } from "./server.mjs";

test("accepts a fixed endpoint and bounds results from untrusted sources", async t => {
  for (const value of ["file:///tmp", "http://user:pass@example.org", "https://example.org/?q=x"])
    assert.throws(() => searchEndpoint(value));
  const seen = [];
  const server = createServer((req, res) => {
    seen.push(req.url);
    const q = new URL(req.url, "http://localhost").searchParams.get("q");
    if (q === "timeout") return;
    if (q === "redirect") { res.writeHead(302,{Location:"/cannot-follow"}); res.end(); return; }
    res.setHeader("Content-Type","application/json");
    if (q === "large") { res.end(" ".repeat(1048577)); return; }
    const results = q === "empty" ? [] : [{ url:"file:///hidden" }, {url:"https://user:pw@example.org"},
      ...Array.from({length:10}, (_, i) => ({url:"https://example.org/" + i, content:"x".repeat(500)}))];
    res.end(JSON.stringify({ results }));
  });
  server.listen(0,"127.0.0.1");
  await once(server,"listening");
  t.after(() => { server.closeAllConnections(); server.close(); });
  const endpoint = searchEndpoint("http://127.0.0.1:" + server.address().port + "/prefix");
  await assert.rejects(publicSearch(endpoint,{query:"test", url:"https://example.org"}));
  const page = await publicSearch(endpoint,{query:"news & weather"});
  assert.deepEqual(seen,["/prefix/search?format=json&q=news+%26+weather"]);
  assert.equal(page.results.length,6);
  assert.equal(page.results[0].snippet.length,220);
  assert.equal((await publicSearch(endpoint,{query:"empty"})).status,"no_results");
  for (const query of ["redirect","large","timeout"])
    await assert.rejects(publicSearch(endpoint,{query}),/unavailable/);
  assert.equal(seen.length,5);
});
