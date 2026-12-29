# OpenCode Runner model profiles

Use a local OpenCode Runner with a configured OpenAI-compatible gateway.
A profile describes one existing endpoint and logical model for one agent.
It does not create a connection, authorize a model, tune the inference server
or change the endpoint. Confirm actual provider capacity first.

The CLI below uses the installed paperclipai command (pc in the operator image).
Use a signed-in board context with permission to edit the selected agent.

```sh
pc agent model-profile "$AGENT_ID" --json
pc agent model-profile "$AGENT_ID" --set '{"baseUrl":"http://inference.example:8080/v1","model":"team/model","limit":{"context":32768,"input":24000,"output":4096},"compactGreetings":true}' --json
pc agent model-profile "$AGENT_ID" --json
pc agent model-profile "$AGENT_ID" --clear --json
```

Set replaces the entire profile. Clear writes null. Both patch only
adapterConfig.openCodeModelProfile and leave the environment map untouched.
The equivalent field can be supplied in an agent create or update payload.
Inspect the saved value and start a new session after editing. A saved
profile alone does not establish that the current route matched it.

- Use the exact base URL without credentials, query or fragment and the
  model ID after the first slash. For office/team/model use team/model.
- The optional limit contains total context and maximum output tokens.
  An optional input allowance plus output must fit inside context.
  OpenCode sees the same context used for Runner context accounting.
  Lower caller output limits are preserved.
- The optional alias changes only the outbound model for a local registry
  connection. Managed connections ignore profiles containing aliases.
- Set compactToolOutput to true to limit each tool result to 4096 bytes and 100 lines and enable automatic compaction. Omit it or set it to false to inherit OpenCode defaults. Include all existing profile fields when updating.
- Optional booleans compactGreetings, compactHistory and compactDocumentTasks
  control the narrow conversational fast path, earlier chat compaction and
  reduced tools for explicit document-only tasks. They default to false.
- Missing or incompatible profiles leave ordinary behavior intact. This
  includes endpoint or model mismatches and profiles exceeding supplied
  connection ceilings. Remote execution is outside this initial scope.

## Upgrade

Old installations relying on implicit provider-specific limits or aliases
need explicit profiles before rollout. Record the existing effective limits,
verify the target alias exists, save the profiles and verify generated OpenCode
settings and actual requests on a new session. Avoid recording private content.

## Task restrictions and exploration

These local OpenCode controls are independent of the model profile.
A task or ancestor containing “Paperclip tools only”, “internal draft only”
or “no external actions” requests the restricted task catalog. Check a new
session. The bridge filters discovery and invocation, including private
operations. OpenCode receives a default deny permission map. Paperclip's
controller still decides which operations to offer and authorize.
This is a workflow aid. For isolation, configure workspace and network
access at the host and enforce permissions on the server.

The runner reads PAPERCLIP_TASK_TOOLS_ONLY, PAPERCLIP_NO_WEBFETCH, PAPERCLIP_NO_SHELL and
PAPERCLIP_NO_SUBAGENTS from its supplied environment. Set a flag to 1 to
enable it. The latter three deny individual OpenCode built-ins while retaining assigned MCP tools. Remove the
setting and start a fresh session to revert. Brief restrictions still apply.

Set PAPERCLIP_LIMIT_EXPLORATION=1 on the server to opt into the local
OpenCode exploration cap. Restart after changing the server environment.
Each bridge permits four general exploratory calls and has a separate
allowance for eight task and document reads. Cached retries consume neither.
After repeated denials, a worker can still save a document, ask a question,
finish or block. An authorized manager can still answer a consultation.
Tool filters only narrow the supplied catalog. Remove the setting to
restore unbounded exploration by this bridge.

## Document reads and completion

With compactToolOutput enabled, use nextBodyOffset as bodyOffset on the same document read.
Offsets count Unicode code points. Restart from zero if the source changes. Large task results
offer a summary and taskOffset pages of JSON. Concatenate jsonFragment values before parsing.
Each page repeats authorization and consumes a read. Existing exploration and 1 MiB bridge
limits still apply. Long successful writes omit the echoed body and retain the revision.
Large lists omit bodies but metadata can still exceed the host limit.

On all profiles, retry a failed edit on the same task and key after reading its latest revision.
Use latestRevisionId as baseRevisionId. If an edit cannot be verified, report the blocker.
Completion checks use saved revisions and the latest event per document within the run.
Older events without a target share a single last-write check.

If a plain-text answer follows an unresolved write, the OpenCode driver requests
one correction within the current turn. An unresolved second answer fails the
turn. Agents can still report a blocker or request review. Tool events carry an
opaque document target through the proxy and runner so unrelated saves cannot
hide a rejected edit on a different document.

With compactHistory enabled, a manager resuming the same task after a
stalled dependency omits earlier assistant reasoning from the provider
request. The saved session, assistant replies, tool calls and receipts remain
intact. Leave this option disabled for providers requiring prior reasoning.

## Questions on assigned tasks

On a local OpenCode task, the server prefers Paperclip's request_human_input
when the tool is available. The runner disables OpenCode's duplicate question
tool and asks the model to finish once it has saved the requested work.
The model can still ask a blocking question. Approval requirements still apply.

To restore the built-in question tool, set PAPERCLIP_PREFER_TASK_QUESTIONS
to the string "0" in the agent environment (adapterConfig.env in an agent
update). Preserve existing environment entries. Remove the override to use
the default in a new session. Chat and remote execution keep their existing
behavior. Without request_human_input the runner keeps its original settings.

### Completion calls

On a matching profile the proxy adds the current contract revision and criterion IDs
to the advertised `paperclip_finish` description. Validation still happens in Paperclip.
For uncompressed Chat Completions event streams the proxy can stop a single malformed
finish call when leaked closing tool markup precedes at least 128 consecutive digits
outside a value or in a broken null field name. OpenCode receives the invalid arguments
and can retry. This never records success. Multiple calls, unsupported frames and
unmatched profiles pass through without this safeguard. The guard is independent of
document compaction.

### Search and task questions

With PAPERCLIP_LIMIT_EXPLORATION=1 the Chat Completions proxy also checks
paired built-in results since the last user message. Three consecutive short
redirect notices or empty file matches hide the corresponding webfetch or
glob tool on the next automatic selection. This cannot stop an existing
batch or inspect history already removed by compaction.

For optional search via the assigned MCP gateway see [the standalone example](../../tools/experimental/searxng-mcp/README.md).

When Paperclip task questions are preferred and available, the build and
plan agents explicitly deny the built-in question tool. Global permissions
alone can be overridden by agent defaults. This preserves the Paperclip input
path for required decisions. It does not authorize automatic approval.

### Accepted blockers

After Paperclip accepts a blocked report, the OpenCode provider proxy omits
tool definitions and selection settings for the remainder of that turn.
The assistant can explain the blocker in its final response. Late Paperclip
operations are rejected before dispatch. Replays of the block itself still
use the existing receipt and conflict checks. A rejected report remains
repairable. This behavior is independent of exploration limits and model
profiles.

This does not cancel already running work or stop a separately scheduled
retry. Tool omission applies to requests routed through the proxy. It
assumes the provider respects a request without tools.

### Assigned app tools

Fresh OpenCode sessions using the live app catalog can call up to two
authorized actions directly. The runner considers at most 16 candidates
and allows 2 KiB total for the additional definitions, subject to the
existing session limits. Only closed object schemas with up to four
simple scalar fields and a small set of supported keywords qualify.
OpenCode adds the server prefix to each name, so the app name reserves
ten characters for it and retains the operation and gateway hashes.

Search and invocation wrappers remain available for other tools and
when direct delivery is deferred. The gateway resolves each call against
its run and applies the same task policy and approval checks. A direct
definition is neither a grant nor a substitute for a connection install.
Legacy sessions retain their existing discovery contract.
