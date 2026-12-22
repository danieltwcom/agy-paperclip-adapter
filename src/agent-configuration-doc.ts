export const agentConfigurationDoc = `# agy_local agent configuration

Adapter: agy_local (external plugin — \`agy-paperclip-adapter\`)

Use when:
- You want Paperclip to drive the Antigravity CLI (\`agy\`) locally on the host machine
- You want conversations resumed across heartbeats via agy's \`--conversation\`
- You want first-class parity between your local Google account login and a Google AI Studio \`GEMINI_API_KEY\`
- You want optional automatic quota fallback to a Gemini API key when your Google account quota runs out

Don't use when:
- You need webhook-style external invocation (use http or openclaw_gateway)
- You only need a one-shot script with no agent loop (use process)
- \`agy\` is not installed on the machine that runs Paperclip

Core fields:
- command (string, optional): defaults to "agy" (or \`AGY_COMMAND\` on the host)
- modelProvider (string, optional): primary authentication method — "" (inherit global default, built-in "account"), "account" (local Google account login), or "gemini" (Google AI Studio GEMINI_API_KEY)
- quotaFallback (string, optional): "" (inherit global default, built-in Disabled), "enabled" (fall back to GEMINI_API_KEY when Google account quota is exhausted), or "disabled". Replaces fallbackToGeminiApiKey, which is still read when quotaFallback is unset (Paperclip redacts config keys ending in "ApiKey")
- model (string, optional): live-synced agy model id across available backends. Defaults to "auto".
- fallbackModel (string, optional): explicit model id override when executing on Gemini API key (billed to the key). Leave blank to auto-resolve account-only models against the live Gemini API catalog, keeping the requested effort tier when it is available.
- effort (string, optional): reasoning effort — options are synced live from \`agy --help\` (e.g. low, medium, high, xhigh, max). Automatically suppressed for effort-suffixed models.
- mode (string, optional): execution mode synced live from \`agy --help\` (e.g. accept-edits, auto, plan).
- agyAgent (string, optional): custom agy agent passed as --agent (names: \`agy agents\`)
- cwd (string, optional): fallback absolute working directory when no Paperclip workspace is attached
- instructionsFilePath (string, optional): absolute path to a markdown instructions file prepended to the run prompt. On a resumed conversation it is only re-sent when the file changed.
- promptTemplate (string, optional): overrides the default Paperclip heartbeat prompt
- bootstrapPromptTemplate (string, optional): extra prompt text injected only on the first run of a conversation
- sandbox (boolean, optional): pass agy --sandbox (default false — Paperclip owns the execution boundary)
- disableSlashCommands (boolean, optional): pass agy --disable-slash-commands
- swarmMode (string, optional): "" (inherit global default, built-in "off"), "off", "on_demand" (activate /swarm when wake payload or context invokes /swarm), or "always" (start new sessions as an agy /swarm coordinator)
- swarmWorkerModel (string, optional): optional model id hint passed to the swarm coordinator for spawned worker agents
- swarmMaxWorkers (number, optional): optional soft cap on concurrent workers spawned by the swarm coordinator
- swarmWorkspace (string, optional): "" (coordinator decides), "inherit" (shared workspace), "share" (per-worker working copy), or "branch" (isolated git clone)
- agySettings (object | JSON string, optional): keys of agy's settings.json for this agent's runs only, e.g. {"orchestrator":{"planner":"Gemini 4 Neon (XHigh)"},"permissions":{"deny":["command(git push)"]}}. Deny rules saved in agy stay in force; modelProvider is ignored; cannot be combined with --settings in extraArgs. No secrets: the value shows up in run details
- extraArgs (string[] | string, optional): additional agy arguments
- env (object | string, optional): KEY=VALUE environment variables or Paperclip secret bindings
- skillsScope (string, optional): "agent" (default) or "global"
- skillsRootPath (string, optional): overrides the per-agent skill root
- mcpPassthrough (boolean, optional): pass this run's Paperclip MCP servers to agy through a run-scoped config that is removed after the run (default true; local targets only)

Operational fields:
- timeoutSec (number, optional): run timeout in seconds (default 3600)
- graceSec (number, optional): SIGTERM grace period in seconds (default 15)
- repeatFailureLimit (number, optional): after this many consecutive runs fail the same way with the same config, later runs are refused without starting agy until a backoff passes (5 minutes, doubling, at most 6 hours); 0 turns it off (default 3, or AGY_REPEAT_FAILURE_LIMIT on the host)

Global configuration (shared across all agents without per-agent edits):
- Environment variables (in \`~/.paperclip/instances/default/.env\` or host environment):
  - \`AGY_AUTH_METHOD=account|gemini\` (default: \`account\`)
  - \`AGY_FALLBACK_TO_GEMINI_API_KEY=true|false\` (default: \`false\`)
  - \`AGY_FALLBACK_MODEL=<model-id>\`
  - \`AGY_SWARM_MODE=off|on_demand|always\` (default: \`off\`)
  - \`AGY_SWARM_WORKER_MODEL=<model-id>\`
  - \`AGY_SWARM_MAX_WORKERS=<positive-integer>\`
  - \`AGY_SWARM_WORKSPACE=inherit|share|branch\`
  - \`AGY_COMMAND=<path-to-agy>\` (used where Paperclip calls the adapter without an agent config: model list, settings form, quota widget)
- Or hot-reloaded file \`~/.agy-paperclip/config.json\` (no Paperclip restart required):
  \`{ "quotaFallback": true, "swarmMode": "on_demand" }\`
  The file also accepts \`mcpPassthrough\` (boolean), which has no environment variable.
- Precedence: Per-agent UI setting > Environment variable > \`~/.agy-paperclip/config.json\` > built-in default.
- Every agent's Paperclip UI dropdown dynamically displays the current effective global default inside its "Use global default (Currently: ...)" label.
`;
