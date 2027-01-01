# Changelog

All notable changes to this project are documented in this file.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Fixed

- A stopped run now tells Paperclip that agy is really gone
  (`resultJson.executionCancellation`). Paperclip 2026.1221 waits for that receipt and
  otherwise answers 409 "provider termination could not be verified". An agent that
  handed its own task to a reviewer lost the handover that way and started over. The
  receipt is sent only after the process is confirmed gone.

### Added

- `supportsToolRefreshOnResume` (while MCP passthrough is on). Paperclip wakes an agent
  with `refreshTools` when it is granted tool access, and used to drop the agy
  conversation and start fresh because the adapter did not declare this. Each run
  already writes a fresh MCP config, so the resumed conversation sees the new tools.
- `skillListingEnvKeys: []`, so Paperclip 2026.1221+ can list skills without decrypting
  the agent's secrets. Older hosts ignore it.
- A repeated-failure breaker. After `repeatFailureLimit` (default 3, host default
  `AGY_REPEAT_FAILURE_LIMIT`, 0 turns it off) runs in a row fail with the same error
  and the same agent config, later runs fail at once with `agy_repeated_failure` and a
  `retryNotBefore` (5 minutes, doubling, up to 6 hours) without starting agy. Quota,
  rate-limit, network and timeout failures never count. State is in
  `~/.agy-paperclip/failure-streaks.json`.
- When agy refuses a run because of one MCP server (for example a connector tool with an
  invalid schema) and names it, the run is retried once without that server.
- Tests run with a throwaway home directory (`test/setup-env.mjs`), so they no longer
  write into the real `~/.agy-paperclip`.
- With quota fallback off, a run on a quota bucket that is recorded as exhausted fails
  at once with `agy_quota_exhausted`, `errorFamily: "provider_quota"` and the recorded
  `retryNotBefore`, without starting agy. Only the cached record is read, so healthy
  runs pay nothing. The stored conversation is kept for the run after the reset.

- **Extra agy settings** (`agySettings`): agy `settings.json` keys for one agent, such as
  the Orchestrator's planner and executor, or deny rules. They are merged with the account
  choice, so quota fallback keeps working, and deny rules saved in agy stay in force.
  **Test environment** has agy check them.
- The **agy agent** field lists agy's custom agents (`agy agents`). Other names can still
  be typed.
- With `skillsScope: "global"` on Windows, a warning in **Test environment** and in the
  run log when agy is older than 1.6.2, which silently skips skills linked with directory
  junctions.

### Fixed

- **Agents get their Paperclip skills again.** Current agy silently ignores a skill link
  that points outside the folders it was given, so every per-agent skill was missing from
  the list agy shows the model, while the run log said it was installed. Skills are now
  copied into the agent's folder and refreshed before every run. Links from older adapter
  versions are replaced automatically.
- agy's **Use AI Credits** setting (`useG1Credits`) is honoured. With it on, a used-up
  plan quota no longer sends runs to the paid Gemini API key or refuses to start agy.
  When the credits are used up too, fallback and fail-fast apply as before.
- agy's `finished_reason` decides how a run that ended early is reported. A timeout whose
  stopped command contained "401" was reported as a missing sign-in, and one containing
  "429" could be retried on the paid API key. A partial answer after a timeout is now a
  failure (`agy_print_timeout`); agy exits 0 in that case, so the run was reported as a
  success. An interrupted run gets `agy_interrupted`.
- Gemini Helium maps to Hydrogen on an API key that does not offer Helium, instead of to
  Neon, the largest model.
- The model selected in agy is detected when its `settings.json` has a byte order mark.
- README: removed the "cheap" profile and the text-table quota fallback, which no longer
  exist, and corrected what it says about `~/.gemini/skills` (current agy loads it).
- agy 1.6.1's "Out of AI credits" is classified as quota exhaustion, so the run gets a
  retry time instead of failing generically.

### Removed

- Low-cost mode (`lowCostMode`, `AGY_LOW_COST_MODE`) and its local Flex/Batch proxy,
  with `batchTurnTimeoutSec`, `batchCoalesceMs`, `flexMaxRetries` and their
  environment variables and `~/.agy-paperclip/batch-jobs.json`. agy talks to the
  Gemini API directly again. Agents that still set one of these get a log line saying
  it is ignored.
- `apiPricing` cost estimates. Key-billed runs no longer report `costUsd`; Paperclip's
  own rate card prices them.
- The cheapest-model profile (`listModelProfiles`).
- Reading quota from the text table of `agy usage`. The adapter needs
  `agy usage --json` (agy 1.5.22 or newer) to read quota.

### Changed

- The per-agent setting `fallbackToGeminiApiKey` is now `quotaFallback`. Paperclip
  redacts config keys ending in `ApiKey`, so its revision history stored
  `***REDACTED***` for the old name and a rollback wrote that string back, silently
  dropping the agent to the global default. The old name is still read when
  `quotaFallback` is unset, and `~/.agy-paperclip/config.json` accepts either name.
- `@paperclipai/adapter-utils` is now a peer dependency (`>=2026.1207.0`). A checkout
  builds against 2026.1214.0, so it no longer loads an older copy than Paperclip runs.
- The per-run skill-sync receipt is one line (`name@version` for each installed skill)
  instead of one line per skill, which made up most of the adapter's log output.
- Live usage checkpoints read each output line once instead of re-parsing the whole
  output every 10 seconds, so their cost no longer grows with the square of the run's
  length. The end-of-run checks share one pass over agy's diagnostics.
- A run with no result event keeps only the last 16 KB of stdout and stderr in
  `resultJson` (with `stdout_omitted_chars` / `stderr_omitted_chars`); the run log
  still has everything.

- README brought up to date with 0.3.0 and the unreleased fixes: every agent setting,
  global defaults (environment variables and `config.json`), Swarm, the npm name
  clash, updating, current requirements, test count and verification status.
- README lists the supported models, as reported by agy 1.6.0 for a Google account and
  for a Gemini API key, with plan requirements and how effort tiers map to model ids.

### Fixed

- `resultJson.num_turns` and `duration_seconds` on a resumed conversation are this
  run's own figures, not the conversation's running totals (which stay under
  `conversation_totals`). The totals are stored in the session as `conversationTotals`.
- "Your AI credits balance is too low" is classified as quota exhaustion even when the
  message also looks like an auth error.
- agy's own print timeout is reported as `agy_print_timeout` instead of
  `agy_network_unavailable`.
- Building the reply text from many response steps is linear again: it was quadratic,
  because each step re-checked the end of the growing string.
- Usage rows recorded for resumed runs before the per-run usage fix (Dec 14) still hold
  the whole conversation's tokens. The adapter cannot change old rows; expect a drop in
  recorded usage at that date.

- A short rate limit (429 / `RESOURCE_EXHAUSTED`) is no longer treated as the account
  quota running out when a live `agy usage` reading shows quota left. Before, it put
  every agent on a 15-minute shared cooldown and, with fallback on, moved them all to
  the paid Gemini API key. Such runs now fail with `agy_rate_limited`
  (`transient_upstream`) and a short `retryNotBefore`, and the healthy reading is kept.
- The run summary is now the whole agy response instead of its first line. Paperclip
  posts that summary as the chat or task reply when the agent did not comment itself,
  so multi-line answers showed up cut to their opening line (e.g. `### 1. Completed`).
- Resumed conversations no longer report agy's running conversation total as one run's
  usage (runs were logged at millions of input tokens). The per-run figure is the result
  minus the total stored after the previous run, or the summed step usage.
- A healthy quota reading pairs its percentage with the reset time of the same limit
  (it used to show the weekly percentage with the five-hour reset).

## [0.3.0] - 2026-12-14

### Added

- Paperclip MCP passthrough: runtime MCP servers and Paperclip's run-scoped control
  tools are written to a run-scoped `.agents/mcp_config.json` outside the workspace,
  passed with `--add-dir`, and removed when the run ends. Toggle with `mcpPassthrough`.
- `retryNotBefore` on runs that fail on account quota with no fallback, taken from
  `agy usage` (or a 15-minute cooldown when no reset time is known).
- Cancellation through the host's abort signal: agy is stopped (process group, then
  kill after `graceSec`; `taskkill` on Windows) and the run returns `cancelled`
  without retrying.
- Estimated `costUsd` on Gemini API key runs from an operator rate card (`apiPricing`),
  halved for Batch and Flex.
- `agy usage --json` for quota (text table kept as a fallback) and `agy login --status`
  in **Test environment**.
- Fresh-session handoff from the host when a conversation starts fresh.
- Structured runtime events (`agy.quota.fallback`, `agy.quota.exhausted`,
  `agy.mcp.passthrough`, `agy.skills.sync_warning`) and usage checkpoints.
- `detectModel()` reads the model selected in agy's settings.
- CI job that builds and tests against the latest Paperclip SDK.

### Changed

- Requires `@paperclipai/adapter-utils` 2026.1207.0 or newer to build. That SDK no
  longer has model profiles; the "cheap" profile is still exported for older hosts.
- Lockfile refreshed, which clears the zod advisory GHSA-mrhx-c7xc-m3w5.
- Everything from the first December review below ships in this version.

### Fixed

- Quota, auth, network and lost-conversation detection no longer scans tool output or
  assistant text. Previously an agent that read code mentioning "429" and then failed
  was retried on the paid Gemini API key, and a date found in that code could set a
  multi-year quota cooldown for every agent.
- Scraped quota reset times are only trusted from agy's own diagnostics, in the future
  and within a week.
- Failed runs always carry an error message (an empty stderr used to yield `null`).
- The session codec keeps `remoteExecution`, so remote targets resume correctly.
- Two `execute()` tests that broke when live CLI probing was added.
- Batch API: polling errors are retried instead of abandoning a still-billing job,
  unexpected failures cancel the job, and jobs orphaned by a crashed process are
  cancelled on the next submission with the same key. Non-SSE `streamGenerateContent`
  answers with a JSON array, as the real API does.
- Flex: connection errors are retried like shed requests; mid-stream failures no longer
  try to write a second status line.
- `pricingContext.serviceTier` reports only what the proxy actually served.
- Truncated runs sum per-step usage instead of keeping the last step only; same-backend
  retries add their usage; cross-backend attempts are listed in `previous_attempts`.
- Per-agent skill sync prunes links to skills removed from the company, re-points links
  to an older skill version, and compares Windows junction targets correctly.
- Account-plan probes (`--version`, `--help`, account `models`, `usage`) no longer
  receive `GEMINI_API_KEY`.

### Added

- Windows-safe probe runner (`execAgyFile`) with `.cmd` shim support and recorded
  probe failures surfaced by `testEnvironment`.
- PowerShell variant of the Paperclip API recipe on local Windows hosts.
- Instructions are only re-sent on a resumed conversation when the file changed.
- Per-agent `batchCoalesceMs` and `flexMaxRetries`; number fields accept strings.
- `AGY_COMMAND` for entry points called without an agent config.
- Paid fallback keeps the requested effort tier when it is live.
- Warnings for invalid `~/.agy-paperclip/config.json` and unterminated quotes in
  `extraArgs`.
- `.gitattributes` (LF), Windows in the CI matrix, README sections on cost safety,
  state files and Windows.

### Changed

- The Batch per-turn timeout field no longer has a form default, so the global
  `AGY_BATCH_TURN_TIMEOUT_SEC` applies unless an agent overrides it.
- Pure result helpers moved from `execute.ts` to `result.ts`.

## [0.2.1] - 2026-09-10

### Added

- Skill delivery on the heartbeat path (`execute()`), not only through an explicit
  `syncSkills()` call, so skills are present from the first turn of a run.
- A skill-sync receipt logged on every run for troubleshooting.

### Changed

- Verified skill sync against a real Paperclip company skill (created through
  `POST /api/companies/{id}/skills`) rather than only synthetic fixtures.
- `DESIGN.md` now points at the filed upstream issue instead of the removed draft
  proposal.
- `--effort` is suppressed when the selected model id already encodes a reasoning
  tier, avoiding a redundant/conflicting CLI flag.

## [0.2.0] - 2026-09-10

### Added

- `listSkills()` / `syncSkills()` implemented against agy's real skill loader,
  including skill root discovery across candidate roots and symlink resolution.

## [0.1.0] - 2026-09-10

### Added

- Initial release: Paperclip external adapter for `agy` (the Antigravity CLI),
  registering the `agy_local` adapter type as a replacement lane for the
  deprecated `gemini_local` adapter.
- Heartbeat prompts, conversation resume across wakes, live tool-call rendering,
  token accounting, and "Test Connection" support.
- Workspace binding, session resume with stale-session rejection, and an
  environment probe for verifying `agy` is installed and authenticated.

[0.2.1]: https://github.com/evgemar/agy-paperclip-adapter/releases/tag/v0.2.1
[0.2.0]: https://github.com/evgemar/agy-paperclip-adapter/releases/tag/v0.2.0
[0.1.0]: https://github.com/evgemar/agy-paperclip-adapter/commit/f10400b4f84225bb458aae55f0b499e2512a85a5
