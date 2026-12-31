# Run diagnostics and workspace registration

This experimental watcher runs with the server heartbeat scheduler. The default is off, including on upgrades from earlier builds of this fork. These settings apply to the whole instance. Configure the server environment and restart it after changes.

| PAPERCLIP_GAP_WATCH_MODE | Behavior |
|---|---|
| Unset, off or unknown | No timer or scan |
| observe | Log detection counts and workspace access errors without database writes |
| annotate | Also add system comments for detected gaps |

Only in annotate mode, set `PAPERCLIP_WORKSPACE_HARVEST_ENABLED=1` to register regular non-hidden top-level files as pending work products when none are registered. This creates local file references. It does not upload files or grant browser access. Existing `PAPERCLIP_GAP_WATCH_DISABLED=1` and `PAPERCLIP_WORKSPACE_HARVEST_DISABLED=1` switches take precedence.

Start with observe. Verify the logged counts before enabling comments. The default lookback is 90 minutes and the default interval is two minutes. Configure these with `PAPERCLIP_GAP_WATCH_LOOKBACK_MIN` and `PAPERCLIP_GAP_WATCH_EVERY_MS`. The watcher scans bounded batches. A longer window can cause older tasks to receive comments. Use a single scheduler for annotations. Concurrent processes do not share an in-flight lock.

## Reading system updates

Each notice describes what Paperclip observed when the check ran. Check current task activity before acting on an older notice. The letters in historical comments, log counters and metadata have these meanings.

| Code | What Paperclip observed | What to check |
| --- | --- | --- |
| A | A successful run reported done without a recorded finish call completing. | Verify the saved result. The warning alone does not establish that work is missing. |
| B | A task workspace had files before any work products were registered. | Check the files and review any automatically registered references. |
| C | The brief requested a decision and there were no non-cancelled question records. | Check whether the decision was handled elsewhere or still needs an answer. |
| D | A run was cancelled after at least two minutes by default, without a recorded agent reply. | Check why it stopped and whether work was saved. |
| E | The latest finished run failed and the task was blocked or in progress. | Check for a queued or active retry before starting another. This signal alone cannot identify a loop or the cause of failure. |
| F | A question was still pending after the configured wait, 30 minutes by default. | Check who can answer and whether the question is still relevant. |

B and C are checked only for runs that trigger A. A pending question can trigger F independently. The watcher does not answer questions, change task status or retry runs.

Workspace registration requires the run's workspace to match the current active task workspace in the same company. Only local task-specific directories under the configured instance root qualify, including retry directories and legacy shared-mode rows with isolated paths. Project directories, repositories, mismatched bindings and symlinks are excluded. A later scan can register files after an earlier comment. Review references before use because local files can change.

To stop future scans, set the mode to off and restart. Existing records remain. To check behavior on a clean database, run the following from the server package.

```sh
pnpm exec vitest run src/services/gap-watch.test.ts src/__tests__/gap-watch.postgres.test.ts
```

## Configure the local server with the CLI

Run these commands as the operator with access to the server environment file.
The command changes the specified file only. Check any service-level overrides
and forward the settings through Compose when relevant. Restart the scheduler
and check the startup logs to confirm which values took effect.

```sh
pc run-monitor --operator-env .env --json
pc run-monitor --operator-env .env --set GAP_WATCH_MODE=observe --set GAP_WATCH_EVERY_MS=120000 --json
pc run-monitor --operator-env .env --json
pc run-monitor --operator-env .env --set GAP_WATCH_MODE=off --json
```

The JSON settings use names without the PAPERCLIP_ prefix. Only monitoring and
completion settings are returned. Save the original settings before editing.
Repeat --set for each value to restore. Use --clear only to reset the whole
monitor group to its defaults. This disables gap monitoring and registration,
restores normal completion feedback and enables ceiling and hot-read diagnostics.

- GAP_WATCH_MODE accepts off, observe and annotate. GAP_WATCH_DISABLED=1 takes precedence.
- WORKSPACE_HARVEST_ENABLED=1 needs annotate mode. WORKSPACE_HARVEST_DISABLED=1 takes precedence.
- CEILING_WATCH_DISABLED and HOT_READ_METRICS_DISABLED accept 0 or 1.
- CONCISE_COMPLETION=1 requests shorter success feedback from the controller.
- Timer intervals ending in EVERY_MS must be at least 1000. Other numeric thresholds
  are positive integers. Use the JSON output to inspect all supported names and units.

## Optional document progress allowance

Native sessions normally end at the configured turn timeout. Operators can
allow one extension per turn for a newly observed document revision.
For example, run `pc run-monitor --operator-env .env --set TURN_PROGRESS_GRACE_SEC=120 --json`,
forward `PAPERCLIP_TURN_PROGRESS_GRACE_SEC` to the server and restart it.
This applies across the instance independently of Gap Watch. Set zero to
disable it. Unlimited turns remain unlimited.

The extension is capped at 300 seconds and one quarter of the configured
timeout, whichever is smaller. At the deadline the Runner looks back up to
two minutes or a quarter of the turn budget, whichever is shorter. Only
committed, completed Paperclip document reads or writes with a distinct
revision identifier in a parseable receipt count. The Runner tracks at most
512 revisions per turn. Repeated reads of the same revision, rejected calls,
truncated receipts and token generation do not refresh this allowance.
Other cancellation and provider deadlines still apply.

## Moving monitor settings between installations

Run the matching CLI on the operator host. Identify the environment file actually loaded by the server. Container environment overrides and settings injected by a process manager are outside the file. Use distinct paths for profiles and environment files. Back up the destination first.

```sh
pc run-monitor --operator-env "$SOURCE_ENV" --export-profile > monitor.json
pc run-monitor --operator-env "$TARGET_ENV" --profile monitor.json --check --json
pc run-monitor --operator-env "$TARGET_ENV" --profile monitor.json --json
pc run-monitor --operator-env "$TARGET_ENV" --profile monitor.json --check --json
```

Check mode never writes. Exit 2 means drift. Review the listed keys before applying. An export contains all supported monitor settings with file defaults filled in. It omits unrelated environment variables. For a partial update supply only the intended settings. For example, this profile enables OpenCode exploration limits and shorter completion receipts while leaving workspace collection off on a default installation.

```json
{
  "version": 1,
  "settings": {
    "LIMIT_EXPLORATION": "1",
    "CONCISE_COMPLETION": "1"
  }
}
```

Gap Watch annotation creates comments. Workspace harvesting can register files for review. Enable each explicitly after reviewing workspace access. Profile application validates their dependencies against the merged settings. Restart or recreate the affected processes, verify the effective settings, and test a fresh assignment. Check mode compares file settings only. Agent permissions, instructions, company policies, providers and tool connections require separate provisioning. To roll back restore the prior file and restart. The group reset also turns exploration limits off.
