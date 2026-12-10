# Agent Team

A self-hosted panel for running a team of coding agents. Each project has a
long-lived **lead** you plan the work with; when you decide on something, the
lead starts **workers** in the repository or a git worktree, and every one of
them is a conversation you can open and join — from a browser, or from a phone
where the panel installs as a home-screen app.

The panel runs Pi (including optional Antigravity ACP through
`pi-antigravity-acp-provider`) and Codex (through `codex app-server`). Sessions
from older direct Claude, Cursor, and pre-Pi `agy` backends remain readable as
history but cannot be sent new work. The panel provides the orchestration and
UI, not a model of its own.

## Quick Deploy & Quick Update

**Fresh install:** `git clone https://github.com/nzh10/agent-team.git`, enter `agent-team`, and follow the [three-command setup](docs/CHEATSHEET.md#quick-deploy-fresh-install). It builds the panel, creates a login and starts a macOS or Linux user service on port 9800.

**Update:** to upgrade an existing instance to the private `.yaat` layout, first follow the [offline migration procedure](docs/DEPLOY.md#migrate-an-existing-instance). For a subsequent code-only change, pull with `git pull --ff-only` in the installed checkout, then run `./scripts/yaat-service.sh deploy-deferred --when-idle --timeout 600`. Save the job ID; check its terminal status before treating the new release as live. For dependencies or an older install, use the [update decision table](docs/CHEATSHEET.md#quick-update-choose-the-path-before-building), not an in-place rebuild of a staged release.

Use TLS and keep authentication enabled when exposing the panel beyond localhost: agents have filesystem access as the service user.

## Documentation map

| Audience                | Start here                                                                                                                                                            |
| ----------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Operators               | [Deploy, update and day-2 cheatsheet](docs/CHEATSHEET.md) · [Deployment, recovery and provider setup](docs/DEPLOY.md) · [Configuration template](config.example.toml) |
| Panel users             | [Native notifications](docs/NOTIFICATIONS.md) · [Subagent trace inspection](docs/SUBAGENT_TRACE.md) · [Usage observations](service/src/usage/README.md)               |
| Agents and contributors | [Architecture, entry points and playbooks](docs/ARCHITECTURE.md) · [Repository rules](AGENTS.md) · [UI conventions](docs/UI_ZEN.md)                                   |

## How the team works

- **Projects and leads** — a project is a repository with a lead session. You
  talk the work over with the lead; it starts worker sessions with a
  complete, self-contained task through the panel's own MCP tools, in the
  repository or one of a few worktrees it reuses rather than making one per
  session. It never starts work you did not ask for.
- **Autonomous workers** — a worker decides what it can itself and asks you,
  in its own session, what is yours to decide; the sidebar marks it
  "your turn". When the task is done it reports to the lead with
  `finish_task`; `report_progress` is only for news that changes the lead's
  plans. The lead steps back: it does not relay, chase or poll.
- **Isolated workers** — for one self-contained task the lead can start a
  worker that sees its own task and nothing else of the project: only
  `report_progress`, `finish_task` and `current_task`, no board, notes,
  issues, history or other sessions. Tagged "isolated" in the sidebar.
- **An objectives board** — objectives with tasks, decisions and dependencies,
  kept current by the workers as they go and read by the lead to talk things
  over with you. A list by area and a dependency graph; each objective is a
  TOML file under the instance's `projects/` directory, editable by hand, with the
  project's notes beside it.
- **A shared, searchable history** — every message, thinking block, tool call
  (input, output and how long it ran) and subagent run of every session is
  stored in `history.db`. Leads and workers search it like grep
  (`search_history`, `read_entry`, `read_session`) and query it with
  read-only SQL (`query_history`): counts, grouping, one tool's calls across
  sessions.
- **Across projects** — leads message each other's projects
  (`list_projects`, `message_project`).
- **Surviving restarts and limits** — a turn a server restart cut off is
  carried on by the panel itself; a turn stopped by a usage limit is retried
  after the window resets.
- **Network outages** — after native short retries fail, a project lead can
  wait up to 30 minutes, including time across service restarts. Worker reports
  accumulate in its inbox; workers are never rerun for a network failure.
  Recovery sends one outage summary with pending reports, not the old task.
  Pi filters superseded empty attempts from model input; native Codex keeps
  the first summary and adds only new reports. Every actual failure stays in
  the transcript. Partial output or tool activity on a recovery attempt,
  uncertain delivery, Stop, archive, or expiry ends automatic recovery.
  Writing during the wait sends the pending context alongside your message
  in one turn. Authentication, quota and unknown errors use their usual paths.
- By default (`init-config` / `config.example.toml`), `[user].language` tells all
  panel sessions to address you in Simplified Chinese. Repository artifacts,
  project-board entries, and agent-to-agent instructions and reports default to
  English unless you explicitly request another language for that content.

## The panel

- **Workspaces** — a folder plus the agents working in it, project or not.
  Each agent keeps a separate session, so two agents in the same repo do not
  share context.
- **A transcript that shows the work**, not just the answer: thinking blocks,
  tool calls with their run times, subagent and background-task cards, and a
  per-message row with effort level and context usage. Long histories page
  in lazily.
- **Pi extension UI** — dialogs accept replies; `notify` shows a short-lived
  notice. Keyed `setStatus` entries and `setWidget` text blocks appear beside
  the composer, grouped by agent. They survive a browser refresh, not a Pi
  process restart. Omit `statusText` or `widgetLines` to clear its key.
  `setTitle` targets a terminal, and `set_editor_text` would overwrite a user's
  local draft: the panel does neither. These and unknown methods are logged
  as unhandled (method and request ID only), never answered as dialogs.
- **Side panels**, floating or pinned beside the chat:
  - _Agents_ — from a lead, every session of the project in a two-line card
    to unfold; from any other session, that session alone: its agents'
    models and context, background tasks and wake-ups, and the buttons to
    stop them.
  - _Files_ — the workspace's tree and its uncommitted changes as diffs; a
    file a reply names opens here.
  - _Objectives_ — the project's board.
- **Run state per agent** — idle, working, waiting on background work, or
  sleeping until a scheduled wake-up. The context figure is the size of the
  turn's last request against the model's window, not a running total.
- **Messages sent while busy** wait in order for a later turn. Use ✕ on a
  queued message to withdraw it. When available, ↑ (**Send into current turn**)
  sends just that message into the active turn. A **steering** message can no longer
  be withdrawn; the badge does not mean the model has read it. Stop ends the
  turn, not the queue. If the message was explicitly unread, it returns to
  its original place. If delivery is uncertain, the panel shows **delivery
  outcome unknown** and never resends it automatically. Native Pi steers at
  a tool boundary; Antigravity ACP remains queue-only.
- **Slash commands** handled by the panel itself: `/effort <level>`,
  `/model <id>`, `/fast [on|off]` (Codex's priority tier), `/context` and
  `/usage`. `/goal` is disabled.
- **Scheduled wake-ups** — an agent can put itself to sleep and come back
  later; the banner says what it is waiting for and when it returns.
- **Git awareness** — branch, dirty count and open PRs per folder.
- **Search** across every workspace's messages from the sidebar.
- **[Native notifications](docs/NOTIFICATIONS.md)** — opt in with the sidebar bell for background alerts on desktop, Android Chrome, and iOS Home-Screen apps.
- **Mobile-first UI** — installable PWA, safe-area aware, composer pinned above
  the keyboard. Coming back from the background re-syncs the open transcript
  and replaces a socket the phone silently dropped, so a turn that finished
  while the screen was off shows as finished. One bundled font (Sarasa Mono
  SC) for Latin and Chinese, so both line up the same on every device.
- **Housekeeping** — workspaces idle past `archive_after_days` are archived:
  history leaves memory (still on disk) and idle CLI processes shut down.
  Sending a message restores them.

### Session attention

The sidebar keeps session positions fixed as turns run. Background sessions show failures or missed schedules first, then requests for input, then a numeric unread badge. Only an answer, failure, or new request for the user's input adds unread attention. The project row summarizes its lead and workers even when folded. A silent active turn shows the time since its last stream event, not a guessed cause.

Switching sessions keeps the reader at the same message, or follows the latest reply if they were already at the bottom. Jump to latest resumes following.

### Account quota

The sidebar keeps the last-observed account limits visible in a compact summary. Open a quota row to see observation time and the manual Refresh button. CPU and memory are under Debug tools. Refresh reads native Codex limits and asks one connected Pi session for its registered providers. Antigravity ACP uses the provider’s `/usage` event; Pi OAuth logins for `openai-codex` and `kimi-coding` use their respective read-only account usage endpoints. None starts a model turn. An unconfigured backend is neutral, not a quota failure. While Pi or ACP is getting ready, the sidebar shows what it is waiting for. Installing the ACP runtime triggers a new read from a connected Pi session. A transient read failure retries that provider at most twice; last-known values retain their original observation time. Pi providers without a verified quota reader report unsupported.

Pi sessions load `/quota` automatically. To use the same command in standalone Pi, run `pi -e /path/to/release/pi-extension.mjs` from an installed checkout. `/quota` checks all registered providers regardless of the current model. Enable `pi-antigravity-acp-provider` for ACP readings. OAuth quota comes from Pi’s credential resolver, not from the native Codex login. No account pooling or credential switching is performed.

## Requirements

- Node.js 26+ (the history is stored with `node:sqlite`)
- A [Codex](https://developers.openai.com/codex/cli) login, if you use Codex
  (`npx codex login` in the repository runs the bundled CLI)

Codex runs as the binary of the `@openai/codex` version pinned in
`service/package.json`, not a `codex` on your `PATH`: bump it there when new
model ids are rejected.

[pixi](https://pixi.sh) is used for the Node toolchain but is optional; plain
`npm` works too.

## Foreground development

For an isolated instance with sample sessions, use the [demo on port 9801](docs/CHEATSHEET.md#day-2-operations). For a plain foreground instance in a development checkout:

```bash
./scripts/yaat-service.sh init-config --base-dir "$PWD/.yaat"  # save the generated login

npm install
npm run build                # webview, then service
AGENT_TEAM_HOST=127.0.0.1 node dist/server.js   # http://localhost:9800
```

With pixi, `pixi run serve` builds and starts in one step.

Use `pixi run dev-webview` for the Vite dev server, `npm test` for unit tests, `npm run test:browser` for geometry and `npm run fmt` for formatting. See the [test command table](docs/CHEATSHEET.md#development-and-tests) for workspace filters and tiers. Set `VERBOSE=1` or pass `-- --reporter=verbose` for detailed Vitest output. Backend mappings replay [recorded fixtures](.agents/skills/capture-sdk/SKILL.md); CI needs no model account.

## Configuration

Use the instance's `config.toml` for all YAAT settings (`config.example.toml` is the template). Installation pins Node, npm and Pi in `[runtime]`. Edit `[[usage.pricing.schedules]]` and `[[usage.pricing.receipts]]` here for [usage estimates](service/src/usage/README.md).
The port and auth cookie secret need a restart. Pi owns provider configuration.

```toml
[auth]                       # omit the section to disable auth entirely
username = "agent"
password = "..."             # compared in plain text; use a long random one
session_secret = "..."       # openssl rand -hex 32
max_age_days = 30

[workspace]
archive_after_days = 14      # 0 disables archiving

[hosts.local]
label = "Local"
type = "local"

[user]
language = "简体中文"          # user-facing panel replies, questions and summaries only

[projects]                   # what new leads (and workers started without a model) run on
model = "gpt-6.2-astra[1m]"   # any model in the picker
effort = "high"
# Opt in to detailed quota snapshots in Lead project_status; false lists only confirmed exhaustion.
quota_details_in_context = false

[pi]                         # keeping [pi] present populates the Pi model picker at startup
exclude_packages = []        # omit `packages` to use locally installed packages in ~/.pi/agent/settings.json
default_model = "provider/model"
default_effort = "medium"
offline = true               # set false to allow Pi npm access on startup

[server]
# Enables self-restart on macOS (`yaat-service.sh init-config` fills this in automatically):
# restart_command = ["launchctl", "kickstart", "-k", "gui/501/com.yaat.server"]
```

Omitting `[user].language` omits only the user-facing chat language rule (agents
choose how to reply to you). With or without this setting, agents write repository
artifacts, project-board entries, and agent-to-agent instructions and reports in
English unless you explicitly request another language for that content. For
example, asking for Chinese code comments leaves unrelated reports in English.
A change to `[user].language` is reflected in Pi's panel instructions on the next turn and in
Codex on thread start or resume in a new app-server process.

If upgrading from a config with `[providers.*]`, migrate custom Pi providers to
`~/.pi/agent/models.json` and remove those tables from `config.toml`. The managed
Pi home links `models.json`; start a new Pi process to pick up changes. Its
`models-store.json` cache is separate and seeded from the user cache only once.
YAAT owns its Pi `settings.json` and the ACP provider's `config.json` and
`sessions.json`. New runtime Pi sessions share only the provider's explicit
`antigravity-acp-provider/gemini` login directory with host Pi. After
`/login antigravity-acp` in host Pi, start a new YAAT Pi session without
redeploying. See [ACP login conflicts](docs/DEPLOY.md#optional-antigravity-acp-runtime)
if both directories already contain local state.
If a package is unsuitable for headless Pi on your machine, list it in
`[pi].exclude_packages`.

### UI interaction telemetry (opt-in)

```toml
[telemetry]
enabled = false
retention_days = 30          # 1–365
```

Telemetry is off by default. When enabled, ordered UI interaction events from
browsers visiting your panel (including mobile browsers) are stored only on your
self-hosted YAAT server, in `state/telemetry.db` under its instance directory. Nothing is sent
to YAAT maintainers or third parties; v1 has no external upload or sharing feature.

Events contain a timestamp, an ephemeral random token per page load, a narrow or
wide layout flag, and a fixed action and outcome. They never contain chat text,
prompts, search terms, file paths, or user, project, workspace or session IDs.
Actions cover panel and usage navigation, workspace switches and archive/restore,
search starts and result picks, draft handoffs from files and the Board, and manual
quota refresh. Add dialogs and confirmations record open, confirm, and cancel.
Current clients do not record search focus; the server still accepts the legacy
`sidebar.search` action. Chat actions include quote picks, composer send attempts
(with same- or cross-session quote scope when known), Jump to latest, file previews,
and requests to stop, withdraw or steer a message. A trace toggle and an explicit detail request are distinct actions;
automatic synchronization and trace refreshes are excluded. Request events do not
imply successful reads, delivery, or stops.

Inspect the local JSON at `/api/telemetry/summary?days=30` (uses the panel's
existing login). It includes counts by layout, action and outcome, up to 30
consecutive transitions with gap buckets, up to 15 contiguous action/outcome
triples pooled across layouts, and up to 10 recent action segments (`recentChains`).
Sequences stay within a tab and break when consecutive actions are more than 60
seconds apart. Turning telemetry off stops collection and closes the database, but does not erase
existing files. Retention pruning runs while telemetry is enabled.

### Environment

| Variable              | Default   | Meaning                                             |
| --------------------- | --------- | --------------------------------------------------- |
| `AGENT_TEAM_PORT`     | `9800`    | HTTP + WebSocket port                               |
| `AGENT_TEAM_HOST`     | `0.0.0.0` | Address the server listens on                       |
| `AGENT_TEAM_BASE_DIR` | `./.yaat` | The instance directory itself (service: `~/.yaat`)  |
| `AGENT_TEAM_WEB_DIR`  | bundled   | Where the built UI is served from                   |
| `AGENT_TEAM_DEBUG`    | unset     | `1` enables the debug rate-limit simulation command |

All instance writes stay inside that directory; YAAT does not add a second `.yaat` below an explicit base. See the [layout and backup map](docs/ARCHITECTURE.md#runtime-layout-distinguish-the-two-roots).

## Available models

The Codex model list is maintained by hand in
[`service/src/config/presets.ts`](service/src/config/presets.ts) and is empty
when the pinned Codex binary is unavailable. Other model ids route to Pi;
`provider/model` is the conventional Pi form.

For Codex, a `[1m]` suffix selects the 872K context window through
`model_context_window`; the plain CLI model id has the suffix stripped.

Agent identities (name, avatar, colour) default to the presets in the same
file and can be configured with `[[agent_presets]]` in `config.toml`. A lead
can pin a worker's identity by exact preset name in `start_session`. Codex
registers panel tools when a thread starts; resumed threads keep their
original tool schema and descriptions.

## Repository overview

`service/` runs sessions, stores history, and serves HTTP and WebSocket clients. `webview/` builds the browser panel. They share data contracts in `shared/`; `scripts/` owns installation, deployment, test runners, and recording tools. The [architecture map](docs/ARCHITECTURE.md) names each subsystem and traces a turn from backend to browser.

## Credits

Originally forked from [16bit-ykiko/agent-team](https://github.com/16bit-ykiko/agent-team) by [ykiko](https://github.com/16bit-ykiko). See [NOTICE](NOTICE) for attribution details.

## License

[Apache-2.0](LICENSE)
