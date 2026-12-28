# Running Paperclip with local models

This branch collects changes from operating a digital organization across
different locally hosted models. It follows upstream Paperclip. Start with
the [development setup](doc/DEVELOPING.md) and a new company. Use this
checkout for the server, UI, CLI and Runner so the versions agree.

## What we learned from operating a digital organization

A short greeting and a delegated research assignment used to start with much
of the same context. A writer could also report success after losing a document
revision conflict. To reproduce these problems, follow a task across the model
request, tool receipt, saved revision and final task status. Measure first reply
latency separately from time to complete useful work.

This fork is an experiment in operating the upstream application with a mix
of models. The operational observations come from hundreds of executions in
one environment. They do not establish general performance gains. We isolate
small, reproducible fixes for upstream review and keep deployment-specific
services and private traces outside this repository.

## Check one capability at a time

1. Create a project and a worker. Verify an ordinary task and inspect its
   saved document. Check a parent task with children, sidebar navigation,
   and wrapping of plain text in Markdown. These UI changes need no model.
2. For OpenCode, verify the gateway and serving limits before setting an
   [agent model profile](packages/paperclip-runner/LOCAL-OPENCODE-MODEL-PROFILES.md).
   Read it back, start a new session and inspect the result. Only configure
   [reasoning](packages/paperclip-runner/LOCAL-OPENCODE-REASONING.md) for
   endpoints that implement the requested fields.
3. To try [local decisions](server/LOCAL-DECISIONS.md), configure the
   operator endpoint, then the company. Chat Completions compatibility
   alone does not provide the separate System One API. Test with synthetic
   data before allowing task content to reach the endpoint.
4. [Run monitoring and workspace registration](server/GAP-WATCH.md)
   are optional. Start in observe mode. Check the scope before enabling
   writes. Use `pc run-monitor --operator-env .env --json` to inspect the
   local file without exposing unrelated settings.
5. Run a controlled edit on a synthetic document. Save a second revision from
   another session before submitting an edit based on the first revision.
   Check that the stale edit fails. Save a different document and verify the
   original issue cannot be closed by that unrelated write. Read the latest
   body, merge both edits, and verify the new current revision and author.
   Check task status separately from the run result.

## Scope and limitations

This is a development branch. UI changes, completion checks, retry limits
and runtime fixes can affect existing companies without configuration.
Back up data and configuration before upgrading. Check an actual saved
deliverable and the run history before judging a task successful.

The standard source build does not include additional deployment-specific
tool filtering, progress timers or a research service. A configured model
limit alone cannot guarantee that every provider request fits. Document
any provider, model, settings and sanitized reproduction when reporting
a failure. Do not attach raw prompts or private company data.
