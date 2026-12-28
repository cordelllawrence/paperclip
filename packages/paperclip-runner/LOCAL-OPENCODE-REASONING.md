# Local OpenCode reasoning experiment

This fork can set reasoning effort for a custom OpenAI-compatible chat endpoint. It works through the Paperclip Runner OpenCode proxy. It does not change direct OpenCode, OpenRouter, or the model server. Enable it only after confirming the endpoint supports the requested fields.

## Configure from the CLI

Use the CLI from this checkout with a board identity that can update the agent.
Read the current profile and save it first. The following example replaces the
whole profile on a new agent. Preserve limits and compaction fields on existing agents.

```sh
pc agent model-profile "$AGENT_ID" --json
pc agent model-profile "$AGENT_ID" --set '{"baseUrl":"http://inference.example:8080/v1","model":"team/model","reasoning":{"default":"medium","delegation":"low","accepted":"off"}}' --json
pc agent model-profile "$AGENT_ID" --json
```

Use low, medium, high or off. Start a new session after changing the profile.
A matching profile's reasoning settings take precedence over the environment
editor below. Restore the saved profile or use --clear if it was absent.
Removing the reasoning object reactivates any legacy environment setting.

## Configure through the agent environment editor

1. Select OpenCode with Paperclip Runner and configure the model and connection. Verify a normal turn first.
2. In the agent environment editor, add a **plain** variable named `PAPERCLIP_OPENCODE_REASONING`. Use a JSON string as the value. Replace the example endpoint and model. Do not include credentials, tokens, or query parameters.
3. Save and start a new session. Verify the outgoing fields using a test endpoint or a private, redacted request trace. Observing a request does not establish that the provider applied the setting.

For fixed effort use this shape.

```json
{"baseUrl":"http://inference.example:8080/v1","model":"team/model","default":"medium"}
```

For optional phase changes use this shape.

```json
{"baseUrl":"http://inference.example:8080/v1","model":"team/model","default":"high","delegation":"low","accepted":"off","compactAcceptedDocument":true}
```

Use the actual gateway base URL without a trailing slash. Use the model identifier in the proxy request before any local alias substitution. For a registry entry selected as `local/team/model`, use `team/model`. For a managed connection selected as `paperclip/team/model`, use `team/model`. Keep any further embedded slashes.

- Low, medium and high send lowercase `reasoning_effort`. Off sends `chat_template_kwargs.enable_thinking=false`. Support is declared by the operator. There is no automatic discovery.
- Delegation applies to a fresh standard assignment whose description starts with “Delegate” or “Please delegate” and at most one follow-up containing only paired task or roster reads. This English heuristic does not authorize actions. Other turns use the default.
- Accepted applies after the controller explicitly acknowledges a completed report and instructs the agent to stop calling tools. A new turn resets the decision. The optional compaction flag retains instructions and the final write and completion pairs only when the current receipt links the matching saved document. Keep it disabled for tasks that require earlier tool results in the final reply.
- Explicit request controls win. Missing, malformed, unrecognized or mismatched settings leave the request to existing behavior. Legacy adapter effort fields do not enable this feature. Existing deployment overlays can still change unconfigured requests.
- To revert, remove the variable and start a fresh session. Clear settings at any wider environment scope if inherited. Use only one configuration source per agent.

## Regression check

From the runner package run `pnpm exec vitest run src/drivers/opencode/local-reasoning.test.ts`. The tests exercise both routing paths against a loopback receiver, including a fresh organization, stale receipts and disabled settings. No production provider is required.
