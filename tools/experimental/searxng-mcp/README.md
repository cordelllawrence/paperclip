# Public search via an assigned MCP connection

This optional, standalone stdio server needs Node.js 22 or later and a trusted
SearXNG instance with JSON output enabled. No npm dependencies. Run
`node --test server.test.mjs` from this directory. To use another search
provider, connect that provider's MCP server instead. Nothing in the runner
requires SearXNG.

## Install with Paperclip

1. Copy server.mjs to a stable read-only path on the MCP runtime host.
   Verify its checksum after copying. Use a private deployment that allows
   local processes. Keep host restrictions in place on shared servers.
2. As a tools administrator, POST an approved template to
   `/api/companies/{companyId}/tools/stdio-templates`. The command and both
   arguments below are examples. Use absolute paths and the trusted base
   URL, without /search, credentials, query or fragment. Generate the JSON
   with Node in this directory to keep the descriptor in sync.

   ```sh
   node --input-type=module <<'JS'
   import { publicSearchTool } from "./server.mjs";
   console.log(JSON.stringify({
     templateId: "public-search.v1", name: "Public search",
     command: "/usr/bin/node",
     args: ["/opt/mcp/server.mjs", "https://search.example.org"],
     tools: [publicSearchTool]
   }));
   JS
   ```

3. POST to `/api/companies/{companyId}/tools/connections` with
   `{"name":"Public search","applicationName":"Public search","transport":"local_stdio","enabled":false,"status":"active","config":{"templateId":"public-search.v1"}}`.
   Save the returned connection ID. Use that ID in place of {id} below.
4. For the fork's native runner, set the server environment variable
   `PAPERCLIP_EXTERNAL_FETCH_CONNECTION_IDS` to a comma-separated list
   including this ID and restart. This marks every tool on these connections
   as external research for task policy checks. It grants no access. Without
   this setting the additional restriction is inactive. A newly created
   connection needs its new ID registered. The task policy uses language
   such as "no web research" or "internal draft only" from the task or its
   immediate parent. This is not a network sandbox. It does not cover other
   clients, shell commands or built-in browser tools.
5. PUT the intended complete assignment list to
   `/api/tool-connections/{id}/installs`, for example
   `{"installs":[{"targetType":"agent","targetId":"<agent UUID>"}]}`.
   Preserve existing assignments when editing. Check agent profiles. An empty
   install list can still permit access through profiles. Disable the
   connection to turn it off.
6. PATCH `/api/tool-connections/{id}` with `{"enabled":true}`, then POST
   `{}` to `/api/tool-connections/{id}/catalog/refresh`. GET
   `/api/tool-connections/{id}/test-agents/{agentId}/access` for both an
   intended and an excluded agent. Check the effective decision. Disable
   immediately if it differs from expectations.
7. POST to `/api/tool-connections/{id}/test-calls` using the allowed agent's
   ID, the exact gatewayToolName from the access response as toolName and
   `{"query":"public keywords"}` as parameters. Confirm results and audit
   history. Separately test a fresh task with research prohibited. Gateway
   test calls do not exercise the native task authority.

Only assign to agents trusted with external queries. Public keywords may
reach external search engines and logs. No redaction of query contents is
guaranteed. The command does not forward credentials or follow redirects.
It limits queries to 200 characters, waits up to eight seconds and reads
at most 1 MiB. It returns up to six untrusted leads including original URLs.
Verify sources before citing them. Empty results differ from tool errors.

## Optional single-lead verification

For a native task with an assigned read-only search connection listed in
`PAPERCLIP_EXTERNAL_FETCH_CONNECTION_IDS`, use this description in the UI
or CLI. The standalone marker is case sensitive.

```text
Evidence: search-lead
Find one public search lead for the requested topic. In the finish summary
write exactly three lines. First write Unverified search lead, then the
exact result title, then its exact URL. If no usable lead is available,
report what blocked you. Do not claim completion.
```

To require an exact substring in the result title, add one standalone line
to the marked task description in either the UI or CLI.

```text
Lead title contains: REF-2027
```

The prefix and match are case sensitive. The value is literal text with
surrounding whitespace trimmed. Empty values, repeated directives and
values over 200 UTF-16 code units prevent completion. Only qualifying
results receive shortcuts. If none qualify, report the missing match as
a blocker and ask for a source. A general prose requirement still relies
on agent judgment. The check cannot establish the truth of a result.

Use this only for a single lead. The marker grants no access. The gateway
records digests of eligible title and URL pairs on allowed searches. A
completion must match a pair from the same company, issue and run. Correct
a mismatch using the existing hits. Empty results and unavailable evidence
both leave this requirement unresolved. Redacted or deleted results cannot
support completion. Use trusted search connections that return the JSON
shape shown by this server. An allowed connection can supply false data.

With the integrated OpenCode Runner, an eligible result can include a short
selection ID. When the provider proxy offers the short finish schema,
pass the ID as `selection` and explicitly set `allRequirementsSatisfied`
to true only if every requirement is met. A blocker remains available.
After three requests the normal tool catalog returns. With the full report
schema, pass the ID alone as the done summary. The Runner expands the ID
to the three lines before the server checks the receipt. IDs are temporary
and scoped to the current run. After a restart use the exact three lines if
the ID is unavailable. A search-related system or external blocker may
receive one reminder to use existing results. If none fits, explain why
and report the blocker again. Other clients can keep using the three lines.

A match confirms what search returned. It says nothing about the page's
accuracy, official status or relevance. This check covers the native finish
summary and ordinary automatic task reply. It does not moderate manually
posted comments, documents, chat replies or other adapters.
