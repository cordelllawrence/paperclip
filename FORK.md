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

## Install RC31 from source

RC31 targets the upstream baseline `e6dc684e38`. Clone this fork's
`rc31` branch and run the commands below from its root. The npm quickstart
in the upstream README installs a different build.

For the tested Linux x86-64 build, use Node 24.22.3, pnpm 9.15.4, Git,
OpenSSL, a C compiler with Node headers, and rustup. Use a non-root account for
embedded PostgreSQL. Start with a new data directory. Keep an existing
installation and its backup separate until you have tested upgrades.

```sh
git switch rc31
(cd packages/paperclip-runner && rustup toolchain install)
pnpm install --frozen-lockfile
export PAPERCLIP_BUILD_COMMIT="$(git rev-parse HEAD)"
pnpm build
pnpm --filter @paperclipai/server build:runtime
```

For a local trial, choose an unused home directory. The example creates a
signing key once. Keep it private and stable across restarts. If you already
manage secrets, use your existing secure provisioning mechanism instead.

```sh
export PAPERCLIP_HOME="$HOME/.paperclip-rc31"
mkdir -p -m 700 "$PAPERCLIP_HOME"
if [ ! -e "$PAPERCLIP_HOME/agent.key" ]; then
  (umask 077 && openssl rand -hex 32 > "$PAPERCLIP_HOME/agent.key")
fi
export PAPERCLIP_AGENT_JWT_SECRET="$(cat "$PAPERCLIP_HOME/agent.key")"
PAPERCLIP_DEPLOYMENT_MODE=local_trusted HOST=127.0.0.1 PORT=3100 \
  PAPERCLIP_MIGRATION_AUTO_APPLY=true NODE_ENV=production \
  node server/dist-runtime/index.mjs
```

Keep this trusted instance on loopback. Automatic migrations here are for
the empty trial database. For shared use, configure authenticated access
before exposing the service. In another terminal at the same checkout,
use the same home directory and the source CLI.

```sh
export PAPERCLIP_HOME="$HOME/.paperclip-rc31"
pnpm paperclipai open
pnpm --silent paperclipai company list --json
```

Create a company and at least one worker in the UI. The deployment check
requires an instance administrator with configuration access. Substitute
the UUID shown by the company list.

```sh
pnpm --silent paperclipai doctor --deployment COMPANY_ID --strict --json
```

The production bundle and source CLI above are the tested workspace paths.
The unpackaged CLI needs its generated npm dependencies, and directly
starting the unbundled server can leave workspace imports unresolved.

## Configure an OpenCode worker

Put the OpenCode executable on the worker PATH. The Linux workspace
installation includes it under `packages/paperclip-runner/node_modules/.bin`.
Set PATH before starting the server and run the native environment check. For an OpenAI-compatible local gateway, use the same
destination URL in the server registry, worker config and agent model
profile. A container's localhost refers to that container. Example server
environment variable to set before starting the service:

```sh
export PAPERCLIP_LOCAL_PROVIDERS='{"team":{"baseUrl":"http://inference.example:8080/v1","displayName":"Team"}}'
```

Example worker configuration in `~/.config/opencode/opencode.json` for
the account running OpenCode. Replace the example endpoint, model name
and limits with values verified on your inference server.

```json
{
  "provider": {
    "team": {
      "npm": "@ai-sdk/openai-compatible",
      "options": { "baseURL": "http://inference.example:8080/v1" },
      "models": { "writer": { "limit": { "context": 32768, "output": 4096 } } }
    }
  }
}
```

Choose `team/writer` for the worker. Check a real request to confirm
the route, tool support and effective token limits. Use the
[CLI guide](cli/README.md) for import bindings and tool assignments.
Import only intended roles, review grants, rebind AI connections and
provision credentials at the destination. Do not share signing keys,
private company exports or provider credentials in this repository.

A passing configuration check is a starting point. Give the lead a small
draft-only assignment requiring a second perspective. Confirm the lead
delegates, can read the saved child documents and resumes automatically.
Inspect the final document and individual tool results before judging
success. A completed tool event can contain a rejected operation.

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
