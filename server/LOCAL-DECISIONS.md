# Local decision settings

Apply migration 0587. Both local modes default to disabled, including on upgrade.
The operator supplies PAPERCLIP_DECISION_URL (full Ollama /v1/systemone endpoint)
and PAPERCLIP_DECISION_MODEL on the server. Use a trusted endpoint reachable
from the server and local Runner. No credentials or redirects are supported.
PAPERCLIP_DECISION_TIMEOUT_MS defaults to 4000 (200–5000). Set PAPERCLIP_DECISION_WARMUP=1
for an optional synthetic startup check.

In company Decision Model settings, test the fixed sample first. Shadow sends
eligible content for classification. Only Apply can act on validated answers.
Start a fresh local OpenCode chat after changes. A confirmed lookup can narrow
the existing tool list. An invalid answer keeps the ordinary path.

Organizational advice also requires the matching company, project and roles
in PAPERCLIP_ORGANIZATIONAL_PROFILE_PATH (default /etc/paperclip-routing/decisions.json).
Review the profile mode before applying advice. Disable both modes to roll back
classification. Remove the operator variables to disable the endpoint and warmup.

The local controls do not configure the cloud connection, grant permissions,
or enroll this provider for inbox prioritization or cloud billing. There is no
automatic provider fallback. Back up the DB, operator configuration and profile.

## Use Ollama for the standard company decision service

1. Configure the operator URL as http://192.168.1.10:11434/v1/systemone
   (substitute the actual private address) and set the exact model tag.
   Use a trusted private network. HTTP does not encrypt the content.
2. In Connections add a shared Local endpoint with Chat Completions,
   No authentication, the corresponding base URL ending in /v1, and the
   model tag in its model list. Existing local URL validation requires a
   private IP or loopback. Use the same address in both places. Limit the
   grant and agent installs to the intended audience.
3. Select that connection in Decision Model, enable, save and run the
   standard test. Check usage history for Ollama and the selected model.
   Re-save after changing the model. A missing endpoint, mismatched model,
   bearer credential or arbitrary gateway cannot authorize local decisions.
4. Enable company-sponsored background decisions only if intended.
   Inbox scoring can send the card context and priority profile to the
   selected provider. Profile writing is a separate text-generation job.
   Review Fast Responses before enabling background work, as it may use
   its own cloud connection. Ollama decisions alone supply no text model.

The shared service records reported token counts when available and a
fixed zero API charge. Hardware costs are outside this estimate. Company
and agent pauses, grant restrictions and budget admission still apply.
Local routing and advice above remain independent. Disable those modes
separately if no classifications should run.

## CLI setup

Use an authorized board context. Replace pc with paperclipai if needed.
Use --json for automation. The server enforces the same authorization as the UI.

```sh
pc decision-model show -C "$COMPANY" --json
pc decision-model test -C "$COMPANY" --local
pc decision-model add-local -C "$COMPANY" --name "Local decisions" --base-url http://127.0.0.1:11434/v1 --model "$MODEL"
pc decision-model show -C "$COMPANY" --json
pc decision-model select -C "$COMPANY" --connection-id "$CONNECTION" --grant-id "$GRANT"
pc decision-model test -C "$COMPANY"
pc decision-model history -C "$COMPANY" --json
pc decision-model routing -C "$COMPANY" --chat shadow --advice disabled
```

The operator endpoint and model must already be configured. Loopback works
only when the service can reach the model there. Add a connection once.
Reuse the eligible connection and grant IDs from show. A shared connection
has no agent installs on creation. Review audience permissions separately.
Selection works for any eligible provider and turns sponsored use off unless
--background is supplied. The ordinary test may charge a cloud provider.
Both tests return a failure exit status for unsuccessful results.

For background scoring, review Fast Responses, select the same approved
connection again with --background, then inspect the instance-wide switch
using `pc decision-model instance-priority`. The explicit --set on or --set off
affects every company. Only an authorized instance administrator should
change it. There is no implicit change when selecting the company model.

Use --chat and --advice together with disabled, shadow or enforced.
To stop company decisions, run both commands below. This clears selection
and disables the independent local modes. It leaves the connections,
operator warmup and instance-wide feature flag in place.

```sh
pc decision-model disable -C "$COMPANY"
pc decision-model routing -C "$COMPANY" --chat disabled --advice disabled
```

## Operator CLI on the server host

Run with filesystem access to the instance. With no path the command uses
the instance .env beside the resolved config. Use --config for another
config or --operator-env for an explicit local file. A remote API context
does not redirect filesystem operations. Do not enter credentials.

```sh
pc decision-model operator --operator-env .env --json
pc decision-model operator --operator-env .env \
  --url http://127.0.0.1:11434/v1/systemone --model example:4b \
  --timeout-ms 4000 --warmup off \
  --profile-path /etc/paperclip-routing/decisions.json --json
```

Use a trusted address reachable from the server and local Runner. Supply
URL and model together on first setup. Subsequent edits preserve omitted
fields. The profile path is inside the server. Provision the JSON file
separately. The command reads the file, without testing the endpoint or
changing company permissions. Use a regular file and a single writer.

Restart the server after editing. For Compose, explicitly forward all five
variables into the service and recreate it. Check for shell or service
overrides. The restartRequired flag describes the current edit only.
Verify company settings and run the local fixed-sample test after restart.

To disable, run `pc decision-model operator --operator-env .env --clear`
and restart. This blanks the endpoint and model, resets timeout and profile
path defaults and turns warmup off. Company routing modes and connections
remain stored. To restore a prior configuration, reapply its saved fields.

## Configure an organizational profile from scratch

Create a company, a project, and two agents. Set the writer's reporting
line to the editor. Obtain their IDs from this installation. Replace the
four placeholders in this example, including the reference in the writer
tuple. Use a file readable by the server, outside the repository.

```json
{
  "mode": "shadow",
  "company": "COMPANY_ID",
  "project": "PROJECT_ID",
  "name": "Editorial",
  "roles": {
    "EDITOR_ID": ["Editor", "Choose between conflicting editorial priorities."],
    "WRITER_ID": ["Writer", "Choose wording for internal drafts.", "EDITOR_ID"]
  },
  "decisions": ["Drafts stay internal until a person authorizes publication."]
}
```

The server reads one profile. Each roles entry gives the role, scope of
authority and optional fallback manager ID. Keep that ID consistent with
the reporting line. The configured worker must own the open, non-private
task in this project. Use a standalone task first. A parent must also be
visible in scope.

Start with company advice in shadow mode. Eligible content can reach the
configured endpoint even in shadow. Use synthetic input. To exercise
routing, set the file mode to enforced and the company advice mode to
enforced. File enforcement alone can add role instructions even when
classification is disabled. Remove the profile to stop those instructions.

For a controlled check include "internal draft" in the brief. Ask the
writer to consult the editor on competing draft priorities using one
question titled "Manager consultation" with wake_assignee continuation.
Verify the saved addressee, answering agent, unchanged owner and one
writer continuation. A classifier result alone grants no permission.
This is a narrow experiment. Arbitrary titles and general project work
are outside this routing contract. Never use it for approval authority.
