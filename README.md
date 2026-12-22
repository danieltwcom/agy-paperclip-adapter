# agy-paperclip-adapter

[![CI](https://github.com/danieltwcom/agy-paperclip-adapter/actions/workflows/ci.yml/badge.svg)](https://github.com/danieltwcom/agy-paperclip-adapter/actions/workflows/ci.yml)

A [Paperclip](https://github.com/paperclipai/paperclip) adapter for **agy**, the Antigravity CLI.

Gemini CLI is deprecated for personal use, which leaves the built-in `gemini_local`
adapter without a viable lane. This package registers a new `agy_local` adapter that
drives `agy` instead, keeping the same Paperclip behaviours: heartbeat prompts,
conversation resume across wakes, live tool-call rendering, token accounting, and
"Test Connection".

It installs as an **external adapter plugin** — no Paperclip fork or patch required.

Current version: **0.3.0**, plus the unreleased fixes listed in [CHANGELOG.md](CHANGELOG.md).

On top of the `gemini_local` feature set it adds:

- Two authentication backends: your local Google account login (the default) or a
  Google AI Studio `GEMINI_API_KEY`, with an opt-in fallback from the account to the
  key when the account quota runs out.
- A shared quota cache read from `agy usage`, so agents stop and wait for the reset
  instead of hammering an exhausted account, and a short rate limit is not mistaken
  for an exhausted quota.
- Paperclip skills delivered as real agy skills, per agent.
- Paperclip MCP servers and run-scoped control tools passed to agy for each run.
- agy's native `/swarm` coordinator, on demand or always.
- Cancellation, Windows support, a live model list and live `--effort` / `--mode`
  options read from the installed agy.

## Requirements

- Paperclip with external adapter support. `@paperclipai/adapter-utils` is a peer
  dependency: 2026.1207.0 or newer works, and a checkout builds against 2026.1214.0 so
  it matches current Paperclip (CI also builds against the latest release).
- Node.js >= 24.11.0
- `agy` on `PATH`, already signed in to Antigravity. agy 1.5.22 or newer is
  recommended: older versions still run, but the adapter cannot read quota without
  `agy usage --json`, and **Test environment** cannot use `agy login --status`.
- Optional: a Google AI Studio `GEMINI_API_KEY`, only if you want the API key backend
  or the fallback to it.

Verify agy independently first:

```bash
agy --version
agy login --status   # agy 1.5.x: exits 0 when signed in
agy models           # must print a model table; empty output means you are not signed in
```

## Install

### From a local checkout

```bash
git clone https://github.com/danieltwcom/agy-paperclip-adapter.git
cd agy-paperclip-adapter
npm install
npm run build          # dist/ is not committed, so this step is required
```

Then register it in Paperclip: **Settings → Adapters → Install adapter**, choose
"local path", and point it at the checkout directory.

Registration is an instance-admin action, so it must be done from a board session.
Agent API tokens get `403 Board access required` on `POST /api/adapters/install`.

After installing, create or edit an agent and set its adapter to
**Antigravity CLI (agy)**, then use **Test Connection** to confirm agy is installed
and authenticated.

### Not on npm

This adapter is not published to npm. The unscoped name `agy-paperclip-adapter` on the
npm registry belongs to an **unrelated package** by another author, so do not install
it by package name: you would get different code. Install from a local checkout as
above.

### Updating

```bash
git pull
npm install
npm run build
```

Then restart Paperclip, or reload the agy adapter while no run is active. A reload
picks up changes to the entry modules (`execute`, `testEnvironment`, the settings form);
changes deeper in the adapter (argument building, parsing, quota) need a
Paperclip restart, because Node keeps those modules cached.

## Configuration

Fields are listed in the order of the agent settings form. Fields marked *global* can
also be set once for every agent (see [Global defaults](#global-defaults)); leaving
them on "Use global default" in the form inherits that value, and the dropdown shows
what it currently is.

**Runtime**

| Field | Default | Notes |
|---|---|---|
| `command` | `agy` | Executable name or absolute path (`AGY_COMMAND` on the host sets the default) |
| `modelProvider` | `account` *(global)* | Authentication method: `account` = local Google account login, `gemini` = Google AI Studio `GEMINI_API_KEY` (billed to the key) |
| `quotaFallback` | disabled *(global)* | `enabled` retries on `GEMINI_API_KEY` when the Google account quota is exhausted. See [Cost safety](#cost-safety-and-state-files). Formerly `fallbackToGeminiApiKey`, which is still read when `quotaFallback` is unset; it was renamed because Paperclip redacts config keys ending in `ApiKey` in its revision history |
| `model` | `auto` | `auto` lets agy choose; otherwise any id from `agy models` (the form lists them live) |
| `fallbackModel` | *(unset, global)* | Model used when running on the API key. Blank = keep Gemini models as-is and map account-only models automatically |
| `effort` | *(unset)* | `agy --effort`. Options are read live from `agy --help` (agy 1.6.0: `none`, `low`, `medium`, `high`, `xhigh`, `max`). Dropped automatically when `model` already encodes an effort tier (e.g. `gemini-4-neon-high`) or is an Orchestrator, because agy rejects `--model` + `--effort` together. See [Supported models](#supported-models) |
| `mode` | *(unset)* | `agy --mode`, options read live from `agy --help` (e.g. `accept-edits`, `auto`, `plan`) |
| `cwd` | *(unset)* | Fallback working directory when no workspace is attached. Created if missing |
| `agyAgent` | *(unset)* | Custom agy agent → `agy --agent`. The form lists what `agy agents` prints on the Paperclip host. An agent defined in a project's `.agents/agents` is not listed, but its name can be typed |
| `sandbox` | `false` | `agy --sandbox`; off because Paperclip owns the boundary |
| `mcpPassthrough` | `true` | Pass this run's Paperclip MCP servers to agy. See [Paperclip MCP servers](#paperclip-mcp-servers) |
| `disableSlashCommands` | `false` | `agy --disable-slash-commands`. Lifted for a turn that starts `/swarm` |

**Swarm** (see [Swarm](#swarm))

| Field | Default | Notes |
|---|---|---|
| `swarmMode` | `off` *(global)* | `off` \| `on_demand` \| `always` |
| `swarmWorkerModel` | *(unset, global)* | Model the coordinator should give its workers |
| `swarmMaxWorkers` | *(unset, global)* | Soft cap on concurrent workers |
| `swarmWorkspace` | *(unset, global)* | `inherit` (shared workspace) \| `share` (per-worker working copy) \| `branch` (isolated git clone) |

**Skills**

| Field | Default | Notes |
|---|---|---|
| `skillsScope` | `agent` | `agent` = per-agent skill root delivered with an extra `--add-dir`; `global` = agy's shared `~/.gemini/config/skills` |
| `skillsRootPath` | *(unset)* | Overrides the per-agent skill root; agy reads skills from `<root>/.agents/skills`. Ignored when `skillsScope` is `global` |

**Prompt**

| Field | Default | Notes |
|---|---|---|
| `instructionsFilePath` | *(unset)* | Markdown instructions prepended to the prompt. On a resumed conversation they are only re-sent when the file changed |
| `promptTemplate` | Paperclip default | Overrides the heartbeat prompt |
| `bootstrapPromptTemplate` | *(unset)* | Injected only on the first run of a conversation |

**Advanced**

| Field | Default | Notes |
|---|---|---|
| `agySettings` | *(unset)* | JSON object with keys of agy's `settings.json`, for this agent's runs only. See [Extra agy settings](#extra-agy-settings) |
| `extraArgs` | `[]` | Extra agy arguments, one per line or space separated. Unterminated quotes are reported as a warning |
| `env` | *(unset)* | `KEY=VALUE` per line, passed to the child process. Bind `GEMINI_API_KEY` here from Paperclip Secrets |
| `timeoutSec` | `3600` | Paperclip run timeout. `agy --print-timeout` is derived from it |
| `graceSec` | `15` | SIGTERM grace period |
| `repeatFailureLimit` | `3` | After this many runs in a row fail the same way with the same config, later runs are refused without starting agy for 5 minutes, doubling up to 6 hours. `0` turns it off. Host default: `AGY_REPEAT_FAILURE_LIMIT`. See [Repeated failures](#repeated-failures) |

Number fields accept strings such as `"30"`.

### Extra agy settings

`agySettings` changes agy's own settings for one agent without touching the
`settings.json` other agents share. For example, to choose the Orchestrator's planner
and to block two commands:

```json
{
  "orchestrator": { "planner": "Gemini 4 Neon (XHigh)" },
  "permissions": { "deny": ["command(git push)", "command(rm -rf)"] }
}
```

- **Deny rules** apply even though runs use `--dangerously-skip-permissions`. In agy, a
  run's `permissions` replace the saved ones. The adapter adds your saved deny rules back,
  but not the saved `allow` and `ask` lists. On a remote target the saved rules cannot be
  read, so list every rule you need here.
- **Mistakes stop the run.** If the field is not a JSON object, or `extraArgs` also has
  `--settings`, the run fails with `agy_config_invalid` before agy starts. agy itself
  rejects unknown keys and wrong types. **Test environment** runs the same check. agy
  accepts a misspelled permission rule without a message, so try a new rule once.
- `modelProvider` is ignored here. Use the authentication method field.
- `useG1Credits` works here too, to turn AI credits on or off for one agent.
- Do not put secrets here. The value is a command-line argument and shows up in run
  details.

### Supported models

The adapter supports whatever your `agy` install lists. The model dropdown is read live
from `agy models` rather than hardcoded, so new models appear without an adapter
release, and you can always run `agy models` yourself to see the exact ids.

What agy offers depends on how it is signed in and on your Antigravity plan. This is
what agy 1.6.0 listed on a Google AI Pro/Ultra account and on a Gemini API key in
December 2026 (Helium was added on December 18 and seen on agy 1.6.1):

| Model | Ids | Google account | Gemini API key |
|---|---|---|---|
| Gemini 4 Neon | `gemini-4-neon-low` / `-medium` / `-high` / `-xhigh` | yes | yes |
| Gemini 4 Carbon | `gemini-4-carbon-low` / `-medium` / `-high` | yes | yes |
| Gemini 4 Hydrogen | `gemini-4-hydrogen-low` / `-medium` / `-high` / `-xhigh` | yes | yes |
| Gemini Helium | `gemini-helium-low` / `-medium` / `-high` / `-xhigh` | yes | not checked |
| Orchestrator (Neon) | `gemini-pro-orchestrator-neon` | yes | no |
| Orchestrator (Carbon) | `gemini-pro-orchestrator` | yes | no |
| Claude Opus 5.5 | `claude-opus-5-5-low` / `-medium` / `-high` | yes | no |
| Claude Sonnet 5.5 | `claude-sonnet-5-5-low` / `-medium` / `-high` | yes | no |
| Gemini 4 Argon | `gemini-4-argon-low` / `-medium` / `-high` | Enterprise only | yes |
| Gemini 3.8 / 3.7 / 3.6 Flash | `gemini-3.8-flash-low` / `-medium` / `-high` (same for 3.7, 3.6) | Enterprise only | yes |
| Gemini 3.1 Pro | `gemini-3.1-pro-low` / `-high` | Enterprise only | yes |

- **Plans:** per [Antigravity's model docs](https://antigravity.google/docs/models),
  Free and Plus accounts get the small models only, with Helium as the default; Neon,
  Carbon, Orchestrator and the Claude models need Pro or Ultra (Claude needs a paid,
  non-trial Pro).
- **Effort is part of the id.** Every listed id already ends in its effort tier, so the
  adapter drops the separate `effort` setting for them, and for both Orchestrator ids,
  which take no effort at all. `effort` only applies to `auto` and to ids without a tier
  suffix.
- **`auto`** (the default) passes no `--model` and lets agy pick.
- **Paid fallback:** account-only models (Orchestrator, Claude) do not exist on the API
  key, so on fallback they map to the newest matching Gemini API family at the same
  effort tier, unless you set `fallbackModel`. Helium maps to Hydrogen when the key does
  not offer Helium, so a small model does not turn into the largest one on a paid key.

Paperclip can also pre-fill a new agent's model from the one selected in agy's own
settings.

### Global defaults

Paperclip's Adapters settings page has no per-adapter form, so shared defaults come from
environment variables or a JSON file. Precedence is: per-agent setting > environment
variable > `~/.agy-paperclip/config.json` > built-in default.

Environment variables go in `~/.paperclip/instances/default/.env` or the host
environment, and need a Paperclip restart:

| Variable | Values |
|---|---|
| `AGY_AUTH_METHOD` | `account` (default) \| `gemini` |
| `AGY_FALLBACK_TO_GEMINI_API_KEY` | `true` \| `false` (default) |
| `AGY_FALLBACK_MODEL` | model id |
| `AGY_SWARM_MODE` | `off` (default) \| `on_demand` \| `always` |
| `AGY_SWARM_WORKER_MODEL` | model id |
| `AGY_SWARM_MAX_WORKERS` | positive integer |
| `AGY_SWARM_WORKSPACE` | `inherit` \| `share` \| `branch` |
| `AGY_COMMAND` | path to agy, for calls that have no agent config (model list, settings form, quota widget) |

`~/.agy-paperclip/config.json` takes the same settings in camelCase and is re-read on
every use, so edits apply without a restart. It also takes `mcpPassthrough`, which has
no environment variable:

```json
{
  "quotaFallback": true,
  "swarmMode": "on_demand",
  "mcpPassthrough": true
}
```

If the file is not valid JSON it is ignored, and **Test environment** shows a warning.

## The one thing worth knowing

**agy does not treat its process working directory as the workspace.** Launched with
cwd set to a project directory, it still wrote its output to
`~/.gemini/antigravity-cli/scratch/`. Passing `--add-dir <cwd>` fixes it.

This adapter therefore *always* passes `--add-dir`. Without it, agent edits land
outside the Paperclip workspace and silently vanish — no error, no diff, nothing to
review. `test/parse.test.js` asserts the flag is present so it cannot regress.

## Skills

Paperclip skills are delivered to agy as real skills, not as prompt text. agy has its
own skill loader that reads `<name>/SKILL.md` with `name`/`description` frontmatter —
the same shape Paperclip already ships — so sync is a copy, not a transform.

What agy loads (checked on agy 1.6.1 and 1.6.2 unless noted):

| Skill folder | Loaded |
|---|---|
| `<any --add-dir root>/.agents/skills/<name>/`, a real folder | yes |
| the same, but a link to a folder outside every `--add-dir` root | **no**, and agy says nothing |
| `~/.gemini/config/skills/<name>/`, a real folder or a link | yes (links on Windows need agy 1.6.2) |
| `~/.gemini/skills/<name>/` | yes (agy 1.1.28 did not) |

The second row is why the adapter copies skills. It used to link them, and since
Paperclip keeps skills outside the workspace, agy never offered them to the model even
though the run log said they were installed. The copies are refreshed before every run,
so an updated skill reaches the agent on its next run.

That every `--add-dir` root contributes its own `.agents/skills` tree is what makes the
default `skillsScope: "agent"` possible: each agent gets a private skill root under
`~/.agy-paperclip/agents/<agentId>/`, passed as a second `--add-dir` after the workspace
one. Nothing is written into your repository, and two agy agents on the same host do not
share a skill set.

Set `skillsScope: "global"` to use agy's shared `~/.gemini/config/skills` instead. It
needs no extra flag, but every agy agent on the host then sees the same skills, and
`listSkills` returns a warning saying so.

> **Clean out `~/.gemini/skills`.** The deprecated `gemini_local` lane linked Paperclip
> skills there. Old agy versions ignored that directory, but current ones load it for
> every agent on the host, so leftovers there are visible to all of them. This adapter
> never writes to it, and a unit test asserts no configuration can resolve to it.

Remote execution targets are not covered: the skill root is a path on the Paperclip
host, so `execute()` logs a note and skips the extra `--add-dir` rather than pointing agy
at a directory that does not exist in the target.

## Behaviour notes

- **Non-interactive:** runs use `--print` with `--output-format stream-json`, plus
  `--dangerously-skip-permissions` because an unattended heartbeat cannot answer a
  permission prompt.
- **Timeouts:** `agy --print-timeout` is set just *below* Paperclip's `timeoutSec`, so
  agy exits on its own and still emits a result event carrying the conversation id,
  rather than being killed mid-stream with the session handle lost.
- **Session resume:** the agy `conversation_id` is stored as `sessionParams` and replayed
  via `--conversation`. A conversation is only resumed when its recorded `cwd` matches
  the current one, because an agy conversation is bound to the directory it was created
  in. A conversation that no longer exists triggers exactly one retry from scratch.
- **Tool refresh on resume:** when Paperclip grants an agent new tool access it wakes
  the agent with `refreshTools`. Each run writes a fresh MCP config, so a resumed agy
  conversation already sees the current tools, and the adapter tells Paperclip so
  (`supportsToolRefreshOnResume`). The conversation is kept instead of being restarted.
  With MCP passthrough off there is nothing to refresh and Paperclip starts fresh.
- **Context compaction:** agy compacts long conversations on its own, and its
  changelog documents `AGY_CLI_AUTO_COMPACT_OVERRIDE` (a token count such as `400K`, or
  a percentage such as `60%`) to compact earlier; it can be set in the agent's `env`.
  That print mode honours it has not been checked yet. Paperclip's own rotation (200
  runs, 2M raw input tokens or 72 hours) stays on as a backstop.
- **Usage:** the adapter reports `usageBasis: "per_run"`. On a fresh conversation agy's
  result event totals the invocation and is used as is. On a resumed conversation agy's
  result event (usage, `num_turns`, `duration_seconds`) is a running total for the whole
  conversation, so the adapter reports the result minus the total stored after the
  previous run, or the sum of this run's steps when no total is stored. `num_turns` and
  `duration_seconds` in `resultJson` are per-run the same way (without a stored total,
  the duration is the run's wall time). The raw totals are kept under
  `resultJson.conversation_totals`.
- **Billing:** reported as a Google subscription. `provider` reflects the *upstream*
  model vendor, since Antigravity also fronts Anthropic and OpenAI models.
- **Session rotation:** when a run starts a fresh conversation and the host offers a
  fresh-session handoff, the adapter adds that bounded history to the prompt, so a
  rotated session does not start cold.
- **Events and usage checkpoints:** quota fallback, quota exhaustion, MCP passthrough
  and skill-sync warnings are also sent as structured runtime events (`agy.*`). Usage
  is reported through the host's usage checkpoint hook while agy streams and once per
  attempt, so a run that dies midway is still accounted for. Streamed checkpoints read
  each output line once, so their cost does not grow with the length of the run.
- **Model detection:** Paperclip can pre-fill the model from agy's own settings
  (`~/.gemini/antigravity-cli/settings.json`, override with `AGY_SETTINGS_PATH`).
- **Sign-in check:** **Test environment** runs `agy login --status` and reports a
  signed-out CLI directly, before trying to list models. It also checks
  `GEMINI_API_KEY` against the Gemini API when the key backend or fallback is on.
- **Run summary:** the summary Paperclip posts as the agent's reply (when the agent did
  not comment itself) is the whole agy response, not just its first line.
- **Quota widget:** Paperclip's quota display shows the Google account's windows from
  `agy usage`, each percentage paired with the reset time of the same limit.
- **Live transcript:** `ui-parser.cjs` renders agy's stream-json in Paperclip's run view
  (tool calls paired with their results), using Paperclip's UI parser contract 1.0.
- **Failure classification:** auth, quota, rate-limit, print-timeout and transient-network
  failures get distinct error codes (`agy_auth_required`, `agy_quota_exhausted`,
  `agy_rate_limited`, `agy_print_timeout`, `agy_network_unavailable`) so Paperclip can
  retry or escalate appropriately instead of treating every failure alike. When agy says
  why a turn ended early (`finished_reason`), that decides first: a run cut off by its
  time limit is `agy_print_timeout` even if agy exits 0, and one stopped from outside is
  `agy_interrupted`. A low AI credit balance (including agy 1.6.1's "Out of AI credits")
  counts as quota, not auth. Only agy's *own* diagnostics are inspected (stderr, non-JSON
  stdout lines, `error` events and the result event's error). Tool output and assistant
  text are ignored, so an agent that reads code mentioning "429" or "unauthorized" is not
  misclassified.
- **Truncated streams:** a run that never emits a result event is reported as failed
  with an explanatory message, not as a silent success, and still bills the summed
  per-step usage it reported. Its `resultJson` keeps only the last 16 KB of stdout and
  stderr (the run log has the rest).
- **Skill-sync receipt:** each run logs one line naming every installed skill as
  `name@version`, plus one line per skill that could not be installed.
- **Retries:** a retry on the same backend (fresh conversation) adds its usage to the
  run. A retry on another backend (account quota -> API key) is recorded under
  `resultJson.previous_attempts` instead, so plan tokens are not billed as API tokens.

## Paperclip MCP servers

Paperclip gives each run its MCP servers (the connectors attached to the agent) and,
on newer hosts, its own run-scoped control tools. The adapter writes them to a
run-scoped `.agents/mcp_config.json` under `~/.agy-paperclip/mcp-runs/<run id>/` and
adds that folder with `--add-dir`, next to the workspace and the skills root. Nothing is
written into your repository or into agy's global `~/.gemini/config/mcp_config.json`.

- The file holds bearer tokens, so it is created owner-only and deleted when the run
  ends, however it ends. Folders left by a crashed process are swept after 24 hours.
- agy only supports Streamable HTTP for remote servers, which is what Paperclip serves.
- Checked against agy 1.5.30: a headless run loads the file from any `--add-dir` root
  and sends the configured `Authorization` header. agy does not report an unreachable
  MCP server in its output, and `agy mcp list` does not show these per-run servers.
- Turn it off per agent with **Pass Paperclip MCP servers to agy**, or for every agent
  with `"mcpPassthrough": false` in `~/.agy-paperclip/config.json`.
- Remote execution targets are skipped: the file would be written on the wrong machine.
- **One bad server does not fail the run.** agy refuses to start when one MCP tool's
  schema is invalid. When agy's own error names a server from this run's config, the
  adapter drops that server and retries the run once, logs which server it dropped
  (and sends `agy.mcp.server_dropped`), and records the failed attempt under
  `resultJson.previous_attempts` with reason `mcp_server_rejected`.

## Repeated failures

Some failures repeat on every wake until someone changes something: a missing key, a
named agy agent that does not exist, a command agy cannot start. After
`repeatFailureLimit` (default 3) runs in a row fail with the same error and the same
agent config, later runs fail at once with `agy_repeated_failure` and a
`retryNotBefore`, without starting agy. The wait is 5 minutes, doubling after each
further identical failure, up to 6 hours. When it passes, one run is let through, and a
success clears the streak.

- Changing the agent's config (including its secrets) clears it, because the streak is
  tied to a hash of the config. Deleting `~/.agy-paperclip/failure-streaks.json` clears
  every agent.
- Quota, rate-limit, network, print-timeout and timeout failures never count, because
  they have their own retry timing, and neither does a cancel or an interrupted run.
- The stored conversation is kept, so the first run after the fix resumes it.

## Cancellation

On Paperclip hosts that pass a cancellation signal, stopping a run sends agy `SIGTERM`
(process group) and `SIGKILL` after `graceSec`; on Windows it uses `taskkill /T`, then
`/T /F`. The run returns `errorCode: "cancelled"` and is not retried.

## Swarm

agy has a native `/swarm` mode: one coordinator conversation that spawns worker agents
on a shared board. The adapter can start it for you:

- `swarmMode: "on_demand"` starts a swarm only when the wake message or task context
  starts a line with `/swarm` (or sets `swarm: true`). Mentions of `/swarm` in the
  agent's instructions file never trigger it.
- `swarmMode: "always"` starts every new conversation as a swarm coordinator.

When a swarm starts, the adapter puts `/swarm` at the very start of the prompt, lifts
`--disable-slash-commands` for that turn so agy expands it, and adds a short note for
the coordinator: there is no `/swarm board` UI in a headless run, workers should report
back to `@coordinator`, isolated worker changes must be merged before the swarm is
killed, plus the worker model, worker cap and workspace mode you configured. The session
remembers that it is a swarm, so later heartbeats resume the coordinator without sending
`/swarm` again.

## Cost safety and state files

Paid usage only happens on the Gemini API key backend. The adapter uses it when an
agent's auth method is `gemini`, or when **Fallback to Gemini API key** is enabled
(off by default) and the Google account quota is exhausted.

- **When fallback triggers:** proactively, when the shared quota cache says the
  account bucket for the model is at 0%; or reactively, when an account run fails and
  agy's own diagnostics report quota exhaustion. The run is then retried once on the key.
  Google returns the same 429 / `RESOURCE_EXHAUSTED` for a short rate limit, so a live
  `agy usage` reading decides: if the bucket still has quota, the run fails with
  `agy_rate_limited` and a short `retryNotBefore` (agy's `retryDelay`, else one minute),
  with no paid retry and no shared cooldown.
- **Which model it uses:** `fallbackModel` if set (per agent, or `AGY_FALLBACK_MODEL`).
  Otherwise Gemini models that exist on the API are used as-is, and account-only models
  (orchestrators, Claude, GPT) map to the newest matching Gemini API family, **at the
  effort tier you asked for** (the `effort` setting or the model's own suffix) when that
  tier is live, else the highest tier.
- **Cost:** key-billed runs report `billingType: "api"` and their token usage, with no
  `costUsd`, so Paperclip's own rate card prices them. Google-account runs report
  `billingType: "subscription"`.

State files, all safe to delete while Paperclip is stopped:

| File | Purpose | Override |
|---|---|---|
| `~/.agy-paperclip/quota-state.json` | Shared Google-account quota snapshot and cooldowns. Delete it to clear a cooldown immediately | `AGY_QUOTA_STATE_PATH` |
| `~/.agy-paperclip/failure-streaks.json` | Per-agent count of identical failures in a row (error signature and a config *hash*, no secrets). Delete it to let every agent run again at once | `AGY_FAILURE_STREAKS_PATH` |
| `~/.agy-paperclip/config.json` | Global defaults (hot-reloaded). Invalid JSON is reported by **Test environment** | `AGY_GLOBAL_CONFIG_PATH` |
| `~/.agy-paperclip/mcp-runs/<run id>/` | Run-scoped MCP config with bearer tokens. Removed when the run ends | `AGY_PAPERCLIP_STATE_DIR` |

When the account quota runs out and no fallback is allowed, the failed run carries
`retryNotBefore` set to the reset time, so Paperclip waits for the reset instead of
retrying into the same limit. Until that reset, later runs on the same quota bucket
(from any agent on the host) fail at once with `agy_quota_exhausted` and the same
`retryNotBefore`, without starting agy. This reads only the cached record in
`quota-state.json`; it never runs `agy usage`, so it costs nothing on a healthy
account. Delete the file to clear it early.

**AI credits:** with **Use AI Credits** on in agy's `/config` (`useG1Credits` in its
`settings.json`, or in a `--settings` argument), agy continues on purchased credits after
the plan quota runs out. The adapter then keeps starting agy on the account instead of
switching to the API key or refusing to run. If agy still refuses because the credits are
used up too, the usual fallback and fail-fast apply for 15 minutes before credits are
tried again.

Quota is read with `agy usage --json` (agy 1.5.22+). On an older agy the quota is treated
as unknown.

A reactive cooldown uses the reset time from `agy usage` when available. A reset time
scraped from error output is only trusted when it is in the future and within a week;
otherwise a 15-minute cooldown is used.

## Windows

- With `skillsScope: "global"`, use agy 1.6.2 or newer. Skills in the shared folder are
  linked with directory junctions, which older versions silently skip. **Test
  environment** and the run log warn about it; `agy update` fixes it. Per-agent skills
  (the default) are copied and work on any version.
- Probes (`agy --version`, `--help`, `models`, `usage`) run `agy` directly and, if it is
  a `.cmd`/`.bat` shim or cannot be started directly, retry through `cmd.exe` with
  proper escaping. A failed probe shows up as a warning in **Test environment**
  instead of silently falling back to built-in defaults.
- On a local Windows host the prompt's Paperclip API recipe uses PowerShell
  (`Invoke-RestMethod`) instead of bash/curl.
- The repo is normalized to LF via `.gitattributes`. If a checkout made before that
  change shows every file as modified, run `git add --renormalize .` once.

## Development

```bash
npm install
npm run build
npm run typecheck
npm test                       # 206 unit tests over captured agy fixtures, no agy needed
npm run verify                 # build + test

node scripts/verify-loader.mjs "$PWD"   # replays Paperclip's plugin-loader, hits live agy
node scripts/verify-e2e.mjs             # real agy runs: workspace binding + resume + stale session
node scripts/verify-skill-sync.mjs      # real agy run: proves a synced skill reaches the model
node scripts/verify-run-skills.mjs      # real agy run: proves execute() alone delivers skills
node scripts/verify-company-skill.mjs <skill-dir> <token>   # real agy run against a real Paperclip company skill
```

`scripts/verify-e2e.mjs` makes real model calls and consumes quota. It asserts the
three things unit tests cannot: that files land in the workspace, that a resumed
conversation remembers the previous turn, and that a stale conversation id is refused.

`scripts/verify-skill-sync.mjs` is the same idea for skills, and it deliberately does
*not* assert on file presence. It syncs a skill containing a random token, runs agy
against an empty workspace, and asserts the model returns that token — the only way it
can, since the token exists nowhere else. A skill directory agy silently ignores is the
failure mode that matters, and only a behavioural assertion catches it.

`scripts/verify-run-skills.mjs` narrows that further to the path a real heartbeat takes:
no `syncSkills()` call at all, just `execute()` with the skill entries in run config, the
way Paperclip's runner invokes the adapter. Against a build without run-time sync the
model answers `NO_SKILL`.

`scripts/verify-company-skill.mjs` closes the last gap: the three scripts above author
their own skill fixtures, so they prove the adapter handles *a* skill directory, not that
it handles the layout the Paperclip server actually writes. This one takes a real company
skill directory as an argument, refuses to run if the token is not already in its
`SKILL.md`, and asserts the model returns it. Verified against
`hea38-agy-skill-probe`, created through `POST /api/companies/{id}/skills`.

See [docs/DESIGN.md](docs/DESIGN.md) for the adapter contract and the agy stream-json
protocol reference.

## Status

- **Daily use:** runs on Paperclip on a Windows host. After the 0.3.0 changes,
  **Test environment** passed there and a live run handed Paperclip's MCP servers to
  agy (December 2026).
- **agy 1.5.x:** MCP passthrough and per-run usage on resumed conversations were
  checked against agy 1.5.30.
- **End-to-end scripts:** the `scripts/verify-*.mjs` checks (loader validation, live
  model discovery, workspace binding, session resume, stale-session rejection, skill
  delivery through `syncSkills()`, through `execute()` alone and for a real Paperclip
  company skill) were last run against agy 1.1.28 and Paperclip 2026.831.1 on macOS
  (arm64), and all passed. They have not been re-run on agy 1.5.x or on Windows.
- **CI:** GitHub Actions typechecks, builds and runs the unit tests on Node 24 for
  Ubuntu, macOS and Windows on every push and pull request, checks the package contents
  with an `npm publish --dry-run`, and runs a second job against the latest
  `@paperclipai/adapter-utils` so a Paperclip SDK change shows up early.

## License

MIT
