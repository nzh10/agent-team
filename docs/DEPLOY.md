# Deploying YAAT (Agent Team)

For copy-paste commands and the update decision table, start with the [operator cheatsheet](CHEATSHEET.md). This manual covers configuration, manager-specific behavior and recovery.

Three commands from a fresh clone:

```bash
./scripts/setup-prereqs.sh --install
./scripts/yaat-service.sh install-deps
./scripts/yaat-service.sh install
```

(Run `./scripts/setup-prereqs.sh` without flags first if you only want a read-only check.)

Verify the server is serving on `http://127.0.0.1:9800`:

```bash
./scripts/yaat-service.sh health
```

`install` creates `~/.yaat/config.toml` with a generated login password (printed once) and `session_secret`, builds the UI and server into `dist/`, and registers and starts the background service (`launchd` on macOS, `systemd --user` on Linux).

---

## How Deployment Is Split

- **Layer 1 — [`scripts/setup-prereqs.sh`](../scripts/setup-prereqs.sh):** one-time machine prerequisites (Node.js 26+, Pi runtime and packages).
- **Layer 2 — [`scripts/yaat-service.sh`](../scripts/yaat-service.sh) + [`scripts/start-server.sh`](../scripts/start-server.sh):** config generation, build, OS service registration, health check, and safe deferred self-redeploy.

The shell entry point locates Node.js 26+ and hands off to the typed operator CLI. `install-deps` and `init-config` work before checkout dependencies are installed. If no compatible Node can be found, `stop` and `status` still work for pre-migration recovery: pass the installed `--label` (default labels still apply). The fallback accepts target selectors (`--base-dir`, `--port`, `--host`, `--label`, `--plist-dir`, `--unit-dir`) and `--dry-run`, and only calls the registered OS manager. It never loads a new registration or deploys.

When installing with an existing `config.toml`, YAAT checks authentication, restart settings and user language using the checkout TOML parser or Python 3.11+ `tomllib` if available. With neither parser, bootstrap can continue, but those settings are unverified: the installer binds to loopback unless you explicitly select a host. Run `install-deps` first if you need the checks.

Run installation from a shell where your preferred Node 26+ and Pi are available. Service startup and deferred deploy use the instance's verified executables without loading a login shell. After removing or moving a pinned installation, run the installer again with the intended toolchain. Python/pip and OpenSSL are not server prerequisites; Node crypto can generate login secrets.

### Migrate an existing instance

The private layout is a breaking change. Use a maintenance window, not deferred deployment. Drain sessions, stop the target service, and ensure no foreground server or deployment controller uses the same data. Back up the **stopped** instance, checkout release control and previous installation together. Release rollback alone cannot undo a storage migration.

From the updated checkout, inspect the plan first. The one-shot utility runs on Node.js 26+ before the launcher loads runtime pins. The typed migrator runs directly on Node, without a loader, Python or a built server bundle. It uses the checkout's pinned TOML parser and schema dependencies. `node scripts/ops/migrate-layout.mjs` accepts the same arguments as the service command. If dependencies are absent, prepare them in the updated checkout with `npm ci` using Node.js 26+ before the maintenance window; the migration itself installs nothing. For a previously installed service with the default data directory:

```sh
./scripts/yaat-service.sh migrate-layout --check --base-dir "$HOME/.yaat" --repo-dir "$PWD"
./scripts/yaat-service.sh migrate-layout --apply --base-dir "$HOME/.yaat" --repo-dir "$PWD"
```

For an old foreground instance stored in the checkout, use `--base-dir "$PWD/.yaat" --repo-dir "$PWD"` with both commands. Resolve reported conflicts from backup; never merge databases or discard an active transaction. The migration checkpoints SQLite, moves the ledgers and keys, updates Pi resume paths, and folds pricing and executable pins into TOML. Running it again is safe. An unfinished `transaction.json` blocks migration. Old `gen-*` directories are **preserved**, but their `current` and `previous` pointers are disarmed: **never launch or relink an old bundle against migrated data**. The launcher requires a bundle built for the current layout. While still stopped, install any changed dependencies and build in the installed checkout:

```sh
npm run build
./scripts/yaat-service.sh doctor --json
./scripts/yaat-service.sh start
./scripts/yaat-service.sh health --wait 15
```

Verify a known project, transcript, Pi session resume path and usage totals, and check that the original Web Push public key and subscriptions survived. The next staged job snapshots the freshly built `dist/` as its compatible rollback generation. To return to the old layout, restore the stopped backup **and** the matching release.

**Automatic post-deploy cleanup:** once a compatible staged cutover completes and no live process references the old pre-layout generations, YAAT automatically removes obsolete `pre-layout-current` / `pre-layout-previous` pointers and prunes unreferenced `gen-*` directories so strictly two versions (`current` and `previous`) remain on disk. Keep your offline backup until you have verified the migrated instance.

### Diagnose a new installation

Open **# → Service diagnostics** in the sidebar for the running service's effective settings and last model probe; `?debug=1` opens that debug toolbar on load. Offline, unhealthy, or degraded installations show an indicator dot on **#** while collapsed and on **Service diagnostics** when expanded. `GET /api/diagnostics` exposes the same report as JSON to an agent, with the panel's normal authentication. Each issue gives a stage, stable code, effective value/source, affected capability, and next step. Proxy values are not printed.

After building, you can diagnose an instance even if the service did not start:

```bash
./scripts/yaat-service.sh doctor --base-dir "$HOME/.yaat"
./scripts/yaat-service.sh doctor --base-dir "$HOME/.yaat" --json
```

`doctor` uses the instance's Node pin and the current release (or `dist/` before the first staged deployment). It reads configuration and local startup inputs and exits nonzero on a startup blocker. Optional ACP profile, runtime and local credential problems are reported separately and do not block panel startup. The offline check starts no backend or provider extension, makes no network or quota calls, and does not write to the instance or host profiles. Remote authorization and the live model catalog are unverified offline. Use the panel report to see the running instance's model discovery and to compare its `systemd --user` or `launchd` environment with the terminal's.

### Optional Antigravity ACP runtime

YAAT does not install a missing ACP runtime on startup, first prompt, or quota refresh. Other configured providers remain usable.

YAAT runs Antigravity through Pi (`pi-antigravity-acp-provider`). Set `[pi.acp].binary` to the operator-installed `yaat-agy-acp` wrapper, or supply its path through `AGY_ACP_BIN`. YAAT checks only the configured executable. The wrapper requires Linux and `agy >= 1.5.26`. Its default overlay also requires a writable tmpfs at `/dev/shm` and working user and mount namespaces. Missing prerequisites stop the proxy with a diagnostic.

_(Older pre-Pi direct `agy` sessions remain read-only history, separate from Pi's Antigravity ACP provider.)_

#### For operators (human-friendly guide)

When running official Go `agy acp` on Linux, requests pass through a small operator-provided host wrapper and proxy between Pi and `agy` (not shipped inside the YAAT repository):

```text
YAAT / Pi (pi-antigravity-acp-provider)
  → ~/.local/bin/yaat-agy-acp            (thin #!/bin/sh entry on Linux)
  → ~/.local/bin/yaat-agy-acp-proxy.mjs  (local JSON-RPC & MCP adapter)
  → agy acp                              (official Go Antigravity CLI; Linux 1.5.26+ in a private mount namespace)
  → YAAT ccpa-proxy                      (loopback telemetry & retry proxy)
```

In plain terms, the host proxy bridges `agy acp` so YAAT sessions work identically to native Pi: it advertises MCP support so `pi_*` panel tools load, bridges YAAT's local HTTP `pi-bridge` with role-scoped folding (`pi_panel_tool`) and >180s tool timeouts, answers sidebar `/usage` quota refreshes using `agy usage --json`, and keeps file-based OAuth + CCPA proxy flags aligned. Runtime tool blocking (`run_command`, `ask_question`, `schedule`, `run_workflow`, `swarm`) is enforced by `agy`'s own `hooks.json`.

The proxy mounts a read-only config for each `agy acp` process. This gives the session bridge its own tool deadline (default 1,800 seconds) instead of the 180-second dynamic HTTP deadline. Other static MCP servers are preserved. The proxy has no automatic transport fallback.

Use the `yaat-agy-acp` wrapper name (or `yaat-agy-acp-proxy.mjs` directly) for this contract. With a deadline over 180 seconds, a root session that already exposes Pi's built-in Bash can request longer commands, up to 10 seconds below the MCP deadline. Omitting `timeout` still defaults to 60 seconds. Other launcher names and the dynamic HTTP debug mode retain the provider's built-in Bash deadline.

Follow these steps as the YAAT service user:

1. **Keep both Google OAuth stores intact.**
   - Run `/login antigravity-acp` in standalone host `pi` once so `acp_token.json` and the Pi OAuth marker exist (`pi-antigravity-acp-provider`, YAAT's offline preflight, and `agy acp --app-data-dir antigravity-acp --gemini-dir <gemini-dir>` read `<gemini-dir>/antigravity-acp/acp_token.json` whenever `AGY_ACP_FORCE_FILE_STORAGE=1` is set). **Do not delete `acp_token.json`.**
   - Install the official `agy` CLI (for example `~/.local/bin/agy`) and complete `agy`'s own Google OAuth login once (`~/.gemini/antigravity-cli/`) so `agy usage --json` (invoked with `GEMINI_HOME` unset for sidebar quota refresh) can authenticate cleanly.

2. **Install the executable wrapper and JSON-RPC stdio proxy.**
   Install the operator-provided proxy script (for example `~/.local/bin/yaat-agy-acp-proxy.mjs`, mode `0755`, matching the wire contract below), then create an executable wrapper (`~/.local/bin/yaat-agy-acp`, mode `0755`):

   ```sh
   #!/bin/sh
   set -eu

   NODE_BIN="${NODE:-$HOME/.local/bin/node}"
   if [ ! -x "$NODE_BIN" ]; then
     NODE_BIN="$(command -v node)"
   fi
   exec "$NODE_BIN" "$HOME/.local/bin/yaat-agy-acp-proxy.mjs" "$@"
   ```

3. **Keep your external MCP servers in `<gemini-dir>/config/mcp_config.json`.**
   The proxy copies those entries into its private overlay and supplies `pi-bridge` with eager tool declarations there. Keep bridge credentials out of the shared file. **Do not rename or atomically replace the shared file while overlay sessions are active**: doing so detaches their single-file mounts from the new path. Drain sessions before editing it. For a dynamic HTTP debug run, use a Gemini directory without a static `pi-bridge` entry.

4. **Block YAAT-forbidden built-in tools with `hooks.json`.**
   Create `<gemini-dir>/config/hooks.json` (mode `0600`):

   ```json
   {
     "yaat-panel-tool-guard": {
       "PreToolUse": [
         {
           "matcher": "^run_command$",
           "hooks": [
             {
               "type": "command",
               "command": "printf '%s\\n' '{\"decision\":\"deny\",\"reason\":\"run_command is disabled in YAAT; use mcp_pi-bridge_pi_bash instead.\"}'"
             }
           ]
         },
         {
           "matcher": "^ask_question$",
           "hooks": [
             {
               "type": "command",
               "command": "printf '%s\\n' '{\"decision\":\"deny\",\"reason\":\"ask_question is disabled in YAAT; use mcp_pi-bridge_pi_ask_questions or ask in plain text and end your turn.\"}'"
             }
           ]
         },
         {
           "matcher": "^swarm$",
           "hooks": [
             {
               "type": "command",
               "command": "printf '%s\\n' '{\"decision\":\"deny\",\"reason\":\"swarm is disabled in YAAT.\"}'"
             }
           ]
         },
         {
           "matcher": "^run_workflow$",
           "hooks": [
             {
               "type": "command",
               "command": "printf '%s\\n' '{\"decision\":\"deny\",\"reason\":\"run_workflow is disabled in YAAT.\"}'"
             }
           ]
         },
         {
           "matcher": "^schedule$",
           "hooks": [
             {
               "type": "command",
               "command": "printf '%s\\n' '{\"decision\":\"deny\",\"reason\":\"schedule is disabled in YAAT; report status and end your turn or delegate to a worker.\"}'"
             }
           ]
         }
       ]
     }
   }
   ```

   - Place this file at `<gemini-dir>/config/hooks.json` (not `<gemini-dir>/hooks.json` or `<gemini-dir>/antigravity-acp/hooks.json`): once `agy` initializes/migrates the store (`config/.migrated`), it reads user hooks from `<gemini-dir>/config/hooks.json` globally for every `cwd` without touching any user repository.

5. **Point `[pi.acp]` in `~/.yaat/config.toml` at the wrapper and set `permissions = "auto_edit"`.**

   ```toml
   [pi.acp]
   binary = "/absolute/path/to/yaat-agy-acp"
   permissions = "auto_edit"
   runtime_updates = "manual"
   # binding_idle_seconds = 600 # 1–86400; default 600 (PI_ANTIGRAVITY_BINDING_IDLE_MS overrides)
   ```

   - `permissions = "auto_edit"` is required with `agy acp`: `agy acp` advertises `default | accept-edits | auto | plan` (no `yolo`), so leaving `permissions = "yolo"` causes `pi-antigravity-acp-provider` to reject prompts, while `auto_edit` maps cleanly to `accept-edits`.
   - YAAT's ACP usage reader accepts `gen_metadata` rows written with `size = 0` by `agy acp 1.5.25+` while keeping the `MAX_METADATA_BYTES` cap.
   - Idle ACP bindings expire after 600 seconds by default (`[pi.acp].binding_idle_seconds`, integer `1–86400`; `PI_ANTIGRAVITY_BINDING_IDLE_MS` in the Pi process environment takes precedence).
   - **Operational note:** after usage sync, YAAT removes a conversation DB and its WAL, SHM and metadata files only when the ledger identifies one owning workspace, its archive and files are older than 30 days, the UUID is absent from both the managed registry and any shared host registry, and SQLite grants exclusive access with every usage row present in the ledger. This also applies to the standard shared host-login directory. Windows retains the entire file set for offline maintenance because SQLite denies deletion while holding the verification lock. Unowned DBs also require offline maintenance. YAAT preserves every registry entry and Pi JSONL history; on unarchive the provider can start a new ACP session from Pi history when it has no saved binding.

6. **Verify in a fresh ACP session.**
   Run `./scripts/yaat-service.sh doctor --json` to confirm the custom runtime path resolves and smoke-test `initialize` and `"/usage"` against the wrapper. Changes to the proxy and static MCP configuration are picked up by newly spawned proxies without a YAAT service restart. If you changed `[pi.acp]` in YAAT's `config.toml`, apply that change with a separately authorized service restart or staged deployment (`./scripts/yaat-service.sh deploy-deferred --when-idle --timeout 600`). Open a fresh `antigravity-acp` session to verify eager `pi-bridge` tools and sidebar quota refresh.

#### For agents and proxy implementers (wire contract)

A bare `exec agy acp ...` does not satisfy the Pi integration contract. Any compliant wrapper + proxy implementation must satisfy these exact invariants:

1. **Shebang outer wrapper (`yaat-agy-acp`):**
   - Must begin with `#!/bin/sh` (`pi-antigravity-acp-provider`'s `directOrWrapper` check skips appending `--uid=` when the configured binary starts with `#!`).
   - Must `exec "$NODE_BIN"` on the proxy script forwarding `"$@"`.
2. **Child spawn & environment:**
   - Resolve `GEMINI_DIR` from `GEMINI_HOME`, else `${PI_CODING_AGENT_DIR:-$HOME/.yaat/state/pi-home}/antigravity-acp-provider/gemini`.
   - Spawn `agy` (`YAAT_AGY_BIN`, default `~/.local/bin/agy`) with:
     `acp --dangerously-skip-permissions --app-data-dir antigravity-acp --gemini-dir <GEMINI_DIR>`
     and append `--cloud_code_endpoint <AGY_ACP_CCPA_BASE_URL>` whenever `AGY_ACP_CCPA_BASE_URL` is set.
   - Set child env `GEMINI_HOME=<GEMINI_DIR>` and `AGY_ACP_FORCE_FILE_STORAGE=1`.
3. **JSON-RPC stdio interception:**

   | Method / direction                                        | Required proxy behavior                                                                                                                                                                                                                                                                                                                                                      |
   | --------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
   | `initialize` (response)                                   | Inject `result.agentCapabilities.mcpCapabilities.http = true` (the provider checks this capability before exposing `pi_*` tools with `AGY_ACP_BIN`).                                                                                                                                                                                                                         |
   | `session/new`, `session/load`, `session/resume` (request) | Bind the supplied HTTP `pi-bridge` URL/headers and remove only that server from `params.mcpServers`. In explicit debug bypass, forward all descriptors unchanged.                                                                                                                                                                                                            |
   | MCP `tools/list` (bridge response)                        | Fold the role-specific entries below behind `pi_panel_tool` (actions `describe` and `call`). Keep unlisted panel tools eager.                                                                                                                                                                                                                                                |
   | `session/prompt` (request, bare `"/usage"`)               | Intercept single-block `"/usage"` prompts, execute `agy usage --json` with `GEMINI_HOME` unset (unless `YAAT_AGY_USAGE_KEEP_GEMINI_HOME=1`), skip epoch-zero (`1970-01-01T00:00:00Z`) reset timestamps, emit `### Quota Limits` Markdown via `session/update`, and finish with `stopReason: "end_turn"`. Abort the in-flight `agy usage` child on matching `session/cancel`. |

   **Private overlay:** check `agy --version`, then perform the actual mount sequence once. If it fails, exit without launching `agy`; do not retry on another transport. In a private `0700` directory under `/dev/shm`, write a `0600` config that preserves all external servers and replaces only `pi-bridge` with a loopback `serverUrl`, per-proxy random Bearer token, `timeoutSeconds` and eager tool declarations. Reject corrupt input; if the shared config does not exist, atomically publish an empty `0600` mount target without overwriting concurrent creations. In a private user/mount namespace bind-mount the file, remount it read-only, unlink it, then exec `agy acp` in a nested user namespace mapped back to the caller's UID/GID. Exempt loopback from HTTP proxies.

   **Native HTTP filter:** queue requests until the first session binding. A session opened without a bridge gets an empty catalog; conflicting descriptors on the same proxy return `-32000`. Stream SSE `notifications/progress`, disable Node's 300-second `requestTimeout`, and propagate cancellation and disconnects upstream. `YAAT_AGY_MCP_TRANSPORT=http` skips the filter and mount sequence, but still checks Linux and the `agy` version; a static `pi-bridge` in the shared config blocks bypass to prevent shadowing.

   Use explicit `FOLDED_TOOLS` and `PRUNED_TOOLS` for the tools actually offered by pi-bridge. Unknown roles keep their panel tools eager.

   | Role                      | Panel entries in `FOLDED_TOOLS` (wire names have a `pi_` prefix)                                                                                                            |
   | ------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
   | Lead                      | write_issues, write_issue_group, write_note, search_history, read_entry, query_history, list_projects, message_project                                                      |
   | Reporting worker          | project_status, read_session, read_board, write_objective, write_item, close_issues, write_issues, write_issue_group, write_note, search_history, read_entry, query_history |
   | Isolated reporting worker | none                                                                                                                                                                        |
   | Unreported                | search_history, read_entry, query_history                                                                                                                                   |

   Keep `pi_subagent` eager for reporting workers, including isolated reporting workers, when offered. Fold it for other roles, including Lead. Fold `pi_bg_wait` and `pi_subagent_supervisor` across all roles. The host proxy's `formatToolSignature()` must retain array element types from the schema, for example `tasks?: string[]` in `write_item`. Keep `write_item` deferred for reporting workers and core for Lead.

   Prune `pi_read`, `pi_edit`, and `pi_write` on ACP, plus `pi_contact_supervisor` on non-subagent parents. Keep `pi_bash`, `pi_grep`, core panel tools and optional `pi_schedule_message` eager. Verify each role's core declarations pass through unchanged.

   Coordinate host changes to the wrapper, proxy, static MCP config and hooks. Start fresh Codex and ACP sessions when validating a YAAT release cutover. Codex 0.172.0 reloads feature defaults on resume, so YAAT sends the same apps and sleep overrides on both RPCs. Historical calls to retired actions remain expandable generic tool cards with shorter summary previews. Retain the default agy agent and system prompts.

4. **Runtime tool guard (`<gemini-dir>/config/hooks.json`):**
   - `agy acp` ignores `_meta.antigravity.disabledTools` and `disableBuiltInTools` for its built-in tools; `PreToolUse` hooks denying `^run_command$`, `^ask_question$`, `^schedule$`, `^run_workflow$`, and `^swarm$` are the authoritative enforcement boundary. `PreToolUse` blocks execution at runtime only and does not remove blocked tools from the model's tool schema.
5. **Environment variables & precedence:**

   | Variable                                            | Effect                                                                                                                                         |
   | --------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
   | `AGY_ACP_CCPA_BASE_URL`                             | Loopback URL of YAAT's `ccpa-proxy`, forwarded via `--cloud_code_endpoint`.                                                                    |
   | `PI_CODING_AGENT_DIR` / `GEMINI_HOME`               | Determines `<gemini-dir>` passed to `agy acp`.                                                                                                 |
   | `AGY_ACP_FORCE_FILE_STORAGE`                        | Defaults to `1` so `agy acp` reads `acp_token.json` without macOS Keychain prompts.                                                            |
   | `PI_ANTIGRAVITY_BINDING_IDLE_MS`                    | Overrides `[pi.acp].binding_idle_seconds` (default `600000` ms).                                                                               |
   | `YAAT_AGY_BIN`                                      | Overrides the `agy` binary path spawned by the proxy.                                                                                          |
   | `YAAT_AGY_MCP_TIMEOUT_SECONDS`                      | Per-tool `timeoutSeconds` written into the Linux private overlay's static HTTP `pi-bridge` entry (positive integer, default `1800`).           |
   | `YAAT_AGY_MCP_TRANSPORT`                            | Set `http` to pass session HTTP servers through (subject to `agy 1.5.26`'s 180s dynamic deadline). Remove the static `pi-bridge` stanza first. |
   | `YAAT_AGY_MCP_GATEWAY` / `YAAT_AGY_MCP_EAGER_TOOLS` | Set the gateway to `0` to disable folding, or list individual tools to declare eagerly.                                                        |
   | `YAAT_AGY_USAGE_KEEP_GEMINI_HOME`                   | Set `1` to retain `GEMINI_HOME` when running `agy usage --json` (default unsets it to use host `agy` credentials).                             |

#### Managed Pi profile and OAuth stores

Catalog probes use Pi's offline mode. If ACP is loaded but its configured executable is missing, normal Pi sessions also skip online background model refresh. Other providers can still serve prompts. Once the configured runtime is available, a new session uses the configured online/offline policy.

YAAT manages `permissions` and `runtimeUpdates` in its own `state/pi-home/antigravity-acp-provider/config.json`, not the host profile. Defaults are `yolo` and `manual` (no automatic runtime upgrades); set `permissions = "auto_edit"` for the Go CLI. To request confirmation, set `[pi.acp].permissions = "default"`. With a custom runtime, diagnostics report enforcement as **unverified**. Configure outbound proxies in `[server.proxy]`; see `config.example.toml`. Restart the service after changing these ACP or proxy settings.

With `pi-antigravity-acp-provider` 0.1.25 or later, YAAT also adds `run_command` to the managed profile's `disabledTools` (for `agy acp`, enforce this with `<gemini-dir>/config/hooks.json` above). Commands can use Pi's Bash tool when the session exposes it; YAAT does not grant Bash to other roles. For an older or unknown provider version, YAAT leaves `disabledTools` unchanged. This policy does not affect standalone Pi.

For Google OAuth, run `/login antigravity-acp` in standalone host Pi as the service user, then start a new YAAT Pi session. YAAT links only `antigravity-acp-provider/gemini` from the host Pi profile when the managed path is absent or an empty directory. An existing link to the host stays in place; re-login updates are available without redeploying. Without a host directory, YAAT leaves an existing local directory alone. If separate directories exist and the managed one is nonempty, YAAT disables ACP for the new session without modifying either store, even if their files look identical or the managed store contains only runtime subdirectories. Stop sessions using the managed copy, choose the login to keep, and move the managed `gemini` aside before trying again. Diagnostics show both paths and the next step. The ACP profile and `sessions.json` remain managed by YAAT.

### Standalone CCPA proxy

Build with `npm run build -w service`, then run the proxy in the foreground:

```bash
node dist/ccpa-proxy.js --port 18080 --base-dir ./proxy-state
# Equivalent: npm run ccpa-proxy -- --port 18080 --base-dir ./proxy-state
```

Run the printed `export AGY_ACP_CCPA_BASE_URL=http://127.0.0.1:<port>` in the terminal that launches `pi`. If that terminal uses an HTTP proxy, include `127.0.0.1,localhost` in `NO_PROXY` and `no_proxy`. `GET /__health` shows local request statistics. YAAT starts its own loopback proxy by default and supplies its URL to Pi unless the child environment already sets `AGY_ACP_CCPA_BASE_URL`; use `[pi.acp.proxy].enabled = false` to disable it. The proxy connects directly to the configured upstream origin, so a system tunnel works but environment HTTP forward proxies are not used for that leg.

Omit `--port` (or use `0`) to select an available port. `--upstream-url` overrides the default upstream. If `--base-dir` is omitted, the proxy uses `AGENT_TEAM_BASE_DIR` or `.yaat` in the current working directory. Stop it with Ctrl-C or `SIGTERM` to flush queued metrics. The bundled CLI only needs Node.js at runtime and does not start the YAAT panel.

Use a separate base directory per proxy instance. Request metrics are appended to `logs/ccpa-proxy-metrics.jsonl` under that directory, with one rotated `.1` file (8 MiB per file). On Unix, the files use mode `0600`. On Windows, restrict access through the base directory's access control list (ACL). Logging is best effort: rows can be dropped when the write queue fills or disk writes fail. Health request statistics summarize the latest 1,024 requests in memory, independent of the log.

---

## Configuration (`config.toml`)

By default `yaat-service.sh` stores runtime state, logs, and `config.toml` under `~/.yaat` (`AGENT_TEAM_BASE_DIR`). Running `node dist/server.js` directly without `AGENT_TEAM_BASE_DIR` uses `.yaat` in the current working directory. An explicit base is the instance directory itself. `[runtime]` in `config.toml` records the launcher's Node, npm and Pi pins; `[[usage.pricing.schedules]]` and `[[usage.pricing.receipts]]` configure the ledger. Release generations are checkout-local, not stored under the instance base.

Common `init-config` flags (run automatically by `install` if `config.toml` does not exist):

```bash
# Custom directory, port, or default model
./scripts/yaat-service.sh init-config --base-dir ~/.yaat --model provider/model --effort high

# Localhost-only without login prompt (defaults host to 127.0.0.1 unless --host is passed)
./scripts/yaat-service.sh install --no-auth
```

Note that `--port` and `--host` are saved in the OS service file written by `install` (`launchd` plist or `systemd` unit), not in `config.toml`.

> [!NOTE]
> Keeping `[pi]` present in `config.toml` enables startup Pi model discovery in the UI picker (`yaat-service.sh init-config` writes `[pi]` by default). When `packages` is omitted (or `packages = []`), Pi auto-discovery manages YAAT's allowlisted local/npm packages (`pi-subagents`, `pi-antigravity-acp-provider`, plus optional local skill packages) while preserving object-form resource filters from `~/.pi/agent/settings.json`; setting explicit `packages = [...]` overrides the allowlist, and `exclude_packages` blocks specific packages.

---

## macOS (`launchd`)

`install` writes `~/Library/LaunchAgents/com.yaat.server.plist` and loads it in your `gui/<uid>` domain.

- **Keychain & GUI session (`Aqua`):** the plist sets `LimitLoadToSessionType = Aqua` so the server and child agent processes run inside your desktop login session and can read the macOS login Keychain and credential helpers. Keep a GUI session logged in (or enable auto-login for headless Macs); SSH-only logins without an active Aqua session do not have a `gui/<uid>` domain.
- **CPU & I/O scheduling (`ProcessType = Interactive`):** both `com.yaat.server.plist` and transient deploy worker plists set `ProcessType = Interactive`. Without it, `launchd` treats the LaunchAgent as `Standard` (`daemon`) and applies a process-tree QoS clamp (`QOS_CLASS_UTILITY`, `PRI = 20T`) plus I/O throttling that child processes (`pi`, `codex`, builds, tests, Chromium) inherit and **cannot** lift with `taskpolicy` or `pthread_set_qos_class_self_np`. On Apple Silicon Macs, that traps the entire server and all worker workloads on Efficiency cores while Performance cores sit idle.
- **In-app restart (`restart_command`):** `init-config` sets `restart_command = ["launchctl", "kickstart", "-k", "gui/<uid>/com.yaat.server"]` under `[server]` in `config.toml`. Without it, UI-triggered server restarts are disabled on macOS.
- **Logs:** written to `~/.yaat/logs/server.out.log` and `~/.yaat/logs/server.err.log` (or view with `./scripts/yaat-service.sh logs`).

### Troubleshooting macOS: Apple Silicon E-core throttling / stale plist

**Symptoms to watch for:** on an Apple Silicon Mac, Activity Monitor shows only Efficiency cores pegged while Performance cores stay mostly idle, host load spikes sharply during parallel worktree builds/tests, Pi sessions feel sluggish or freeze under load, or fast tests time out unexpectedly.

**Quick check (read-only):**

```bash
grep -n ProcessType ~/Library/LaunchAgents/com.yaat.server.plist
launchctl print "gui/$(id -u)/com.yaat.server" | grep -E "pid =|spawn type"
ps -M -o pid,pri,stat,comm -p <server-pid>
```

- **Bad (throttled / stale plist):** `ProcessType` is missing from the plist, `launchctl print` shows `spawn type = daemon (3)`, and `ps -M` shows all threads pinned at priority **`20`** (`20T`, `QOS_CLASS_UTILITY` clamp).
- **Good:** the plist contains `<key>ProcessType</key><string>Interactive</string>`, `launchctl print` shows `spawn type = interactive (4)`, and `ps -M` shows normal priority **`31`** or higher (`31T` / `37T`, `QOS_CLASS_DEFAULT`+).

**How to fix (external shell, when sessions are idle):**

`deploy-deferred --when-idle` and `restart` (`launchctl kickstart -k`) reuse `launchd`'s already-loaded in-memory job definition—they **do not** rewrite or re-read `~/Library/LaunchAgents/com.yaat.server.plist`. Whenever the plist template changes (or an older installation predates `ProcessType = Interactive`), drain active sessions and reload the registration once from an **external terminal** in the installed checkout (never from inside a YAAT session, because `bootout` immediately terminates the server and active agent processes):

```bash
./scripts/yaat-service.sh install --no-build
./scripts/yaat-service.sh health --wait 15
```

This keeps your existing `~/.yaat/config.toml`, rewrites `com.yaat.server.plist`, and reloads it via `launchctl bootout` + `bootstrap`. Pass `--host`, `--port`, `--base-dir`, or `--label` if your installation uses non-default values.

---

## Linux (`systemd --user`)

`install` writes `~/.config/systemd/user/agent-team-server.service`, runs `daemon-reload`, and executes `enable --now`.

- **Logs:** view via `./scripts/yaat-service.sh logs` or `journalctl --user -u agent-team-server -f`.
- **Keep running after SSH logout:** run `loginctl enable-linger "$USER"` once if your machine does not keep user services alive when disconnected.

---

## Updating & Self-Deployment

YAAT keeps strictly **two release versions on disk** (`current` and `previous`) plus `state.json` under `.yaat/releases/`. Every completed deploy or rollback automatically prunes unused `gen-*` directories and legacy deploy files. Run deployment commands from the **installed checkout** (pass `--base-dir`, `--label`, and `--port` if non-default). All operator commands emit concise human output (`<= 20` lines) by default and structured JSON with `--json` (required for agents). See [CHEATSHEET.md](CHEATSHEET.md#quick-update-choose-the-path-before-building) for the update decision table.

### Immediate force deployment & rollback

From an **external shell**, run `deploy --force` (optional `--verify`, `--dry-run`) or `rollback`:

```sh
./scripts/yaat-service.sh deploy --force --verify
./scripts/yaat-service.sh rollback
```

`deploy --force` cancels any waiting deferred deploy, stages a fresh generation under `.yaat/releases/gen-<id>` (snapshotting `dist/` on the first staged deploy), swaps `current`, restarts in place (`launchctl kickstart -k` on macOS, `systemctl --user restart` on Linux) or retries `bootstrap` when stopped, verifies identity and `/manifest.webmanifest`, rolls back to `previous` on failure, and auto-prunes unused generations.

### Safe deferred deployment

From inside a panel session, schedule a detached OS worker (`systemd-run --user` on Linux, one-shot LaunchAgent on macOS) and finish your turn:

```bash
git pull --ff-only && ./scripts/yaat-service.sh deploy-deferred --when-idle --timeout 600
./scripts/yaat-service.sh deploy-status
./scripts/yaat-service.sh deploy-cancel
```

The worker builds the candidate, polls `deploy.sock` until active workspaces drain (recording `blockingWorkspaces` for `deploy-status`), seals the server, and runs the same cutover, verification, rollback, and auto-prune path.

---

## Running a Dev Instance

Use a separate development checkout with dependencies installed and `npm run build` complete. Run a second instance on another port and a fresh base directory so it never touches the production instance:

```bash
demo_dir="$(mktemp -d)"
npm run demo -- "$demo_dir"
./scripts/yaat-service.sh init-config --base-dir "$demo_dir" --no-auth
AGENT_TEAM_HOST=127.0.0.1 AGENT_TEAM_PORT=9801 AGENT_TEAM_BASE_DIR="$demo_dir" node dist/server.js
```

To register a separate background service for dev, pass distinct `--label`, `--port`, and `--base-dir` flags to `yaat-service.sh install`.

---

## Service CLI Reference

See the [operator cheatsheet](CHEATSHEET.md) or run the CLI with `--help` for the full command list (`migrate-layout`, `install-deps`, `init-config`, `install`, `start`/`stop`/`restart`, `status`, `doctor`, `logs`, `health`, `deploy --force`, `rollback`, `deploy-deferred`, `deploy-status`, `deploy-cancel`, `uninstall`).

Key flags: `--json` (supported on all operator commands), `--base-dir`, `--port`, `--host`, `--label`, `--plist-dir`, `--unit-dir`, `--model`, `--effort`, `--username`, `--password`, `--no-auth`, `--no-build`, `--no-start`, `--verify`, `--force`, `--offline`, `--dry-run`, `--wait`, `-n`, `--no-follow`.
