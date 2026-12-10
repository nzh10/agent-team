# YAAT Operator Cheatsheet

Run service commands as the service user from the **installed checkout**. Add `--base-dir`, `--label`, and `--port` for non-default instances. Agents must pass `--json` to `./scripts/yaat-service.sh`. Full details: [DEPLOY.md](DEPLOY.md) · [ARCHITECTURE.md](ARCHITECTURE.md).

## Quick deploy: fresh install

```sh
git clone https://github.com/nzh10/agent-team.git && cd agent-team
./scripts/setup-prereqs.sh --install
./scripts/yaat-service.sh install-deps
./scripts/yaat-service.sh install
./scripts/yaat-service.sh health --wait 15
./scripts/yaat-service.sh doctor --json
```

1. `setup-prereqs.sh` checks Git, curl, Node.js 26+, npm, and Pi. On Linux, run any system install command it prints, then rerun it. Log in to Pi providers interactively.
2. `install` builds YAAT, creates `~/.yaat/config.toml` if missing, prints the first-run login password (save it), and starts the service on `http://127.0.0.1:9800`.
3. **Linux:** run `loginctl enable-linger "$USER"` if the user unit must stay up after logout. **macOS:** `launchd` runs in your logged-in Aqua GUI session.

## Quick update: choose the path before building

Check if dependencies changed first: `git fetch && git diff --name-only HEAD..@{upstream} -- package-lock.json package.json service/package.json webview/package.json`.

| Situation                                             | What to run                                                                                    |
| ----------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| Code-only update (from inside a YAAT panel session)   | Use **Safe deferred deploy** below.                                                            |
| Code-only update, stopped service, or stuck deploy    | Use **Force deploy / rollback** below from an external shell.                                  |
| Dependencies (`package*.json`) changed                | Stop service, back up instance, run `install-deps`, then `deploy --force --verify`.            |
| OS service definition changed (`plist` / `systemd`)   | Wait for idle, then run `./scripts/yaat-service.sh install --no-build` from an external shell. |
| One-time legacy layout upgrade or incompatible schema | Follow [Migrate an existing instance](DEPLOY.md#migrate-an-existing-instance) before starting. |

**Safe deferred deploy (panel default):**

```sh
git pull --ff-only && ./scripts/yaat-service.sh deploy-deferred --when-idle --timeout 600
./scripts/yaat-service.sh deploy-status
./scripts/yaat-service.sh health
```

End your turn after scheduling so cutover can run. `deploy-status` lists `blockingWorkspaces` if waiting.

**Force deploy, cancel, and rollback (external shell only):**

```sh
git pull --ff-only && ./scripts/yaat-service.sh deploy --force --verify
./scripts/yaat-service.sh deploy-cancel
./scripts/yaat-service.sh rollback        # or: rollback --force
```

**Dependency update:** drain sessions, run `./scripts/yaat-service.sh stop`, back up `~/.yaat`, then run `git pull --ff-only && ./scripts/yaat-service.sh install-deps && ./scripts/yaat-service.sh deploy --force --verify`.

## Day-2 operations

| Task                                      | Command                                                                                                                                                             |
| ----------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Service status & recent logs              | `./scripts/yaat-service.sh status` · `./scripts/yaat-service.sh logs -n 80 --no-follow`                                                                             |
| HTTP check & offline diagnostics          | `./scripts/yaat-service.sh health` · `./scripts/yaat-service.sh doctor --json`                                                                                      |
| Fast restart (no build, interrupts turns) | `./scripts/yaat-service.sh restart`                                                                                                                                 |
| Remove OS service (keeps `~/.yaat` data)  | `./scripts/yaat-service.sh uninstall`                                                                                                                               |
| Log in to pinned Codex CLI                | `npx codex login` (in the installed checkout)                                                                                                                       |
| Optional Antigravity ACP setup            | Set `[pi.acp].binary` to Linux `yaat-agy-acp` (`agy >= 1.5.26`), `permissions = "auto_edit"`, and `hooks.json`. [Guide](DEPLOY.md#optional-antigravity-acp-runtime) |
| Standalone CCPA proxy                     | `node dist/ccpa-proxy.js --port 18080 --base-dir ./proxy-state` ([Proxy settings](DEPLOY.md#standalone-ccpa-proxy))                                                 |

**Isolated demo (dev checkout, port 9801):**

```sh
demo_dir="$(mktemp -d)"
npm run build && npm run demo -- "$demo_dir"
./scripts/yaat-service.sh init-config --base-dir "$demo_dir" --no-auth
AGENT_TEAM_HOST=127.0.0.1 AGENT_TEAM_PORT=9801 AGENT_TEAM_BASE_DIR="$demo_dir" node dist/server.js
```

## Compatibility & quick fixes

### Gemini pools

`[pi]` defaults to `gemini_pool_priority = ["antigravity-acp", "google-ai-ultra"]`.
Reverse the order to prefer Ultra. The list must include both IDs exactly once.
In the sidebar's **Quota used** section, the selected Gemini pool's name is underlined.
When there are no usage windows, **Ultra** shows **Ready** or **Not available**.

### Antigravity ACP (`agy acp` + `pi-antigravity-acp-provider`)

| Symptom / compatibility trap                                                            | Why (short)                                                                                                                                                           | How to fix                                                                                                                                                                                                                                                        |
| --------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `acp_runtime_missing`                                                                   | YAAT requires a configured executable. The Linux `yaat-agy-acp` wrapper uses a read-only MCP overlay (`agy >= 1.5.26`, writable `/dev/shm`, user + mount namespaces). | Install `yaat-agy-acp` + `yaat-agy-acp-proxy.mjs`, set `[pi.acp].binary`, and keep both logins (`pi` `/login antigravity-acp` and `agy` OAuth). See [ACP setup](DEPLOY.md#optional-antigravity-acp-runtime).                                                      |
| `pi_bash` explicit `timeout` clamped to `150s`                                          | `pi-antigravity-acp-provider >= 0.1.26` caps `builtin:bash` at 150s assuming a 180s MCP limit.                                                                        | Use the Linux `yaat-agy-acp` overlay wrapper (default 1,800s; `YAAT_AGY_MCP_TIMEOUT_SECONDS`). YAAT root sessions then allow up to `timeoutSeconds - 10s` (omitted timeout stays 60s). Under dynamic 180s MCP, run long commands in the background to a log file. |
| `/compact` fails with `do not fit in 180000 bytes`                                      | Antigravity ACP caps a single prompt at 180,000 UTF-8 bytes. The Pi provider extension, not YAAT, handles oversized compaction requests.                              | Update `pi-antigravity-acp-provider` to a release with oversized compaction support. If unavailable, switch briefly to a non-ACP model, run `/compact`, then switch back.                                                                                         |
| Stale models / bogus `xhigh` (e.g. `gemini-4-carbon-xhigh`) or `Unknown model ID`       | YAAT runs Pi offline (`PI_OFFLINE=1`), so cached `models-store.json` can go stale; a transient `503 circuit_breaker` on `loadCodeAssist` also hides models briefly.   | Refresh the catalog once in online standalone `pi` and sync `~/.yaat/state/pi-home/models-store.json`. If logs show `503 circuit_breaker`, wait a moment and retry.                                                                                               |
| Built-in `agy` tools (`run_command`, `ask_question`, `schedule`, `swarm`) still execute | `agy acp` does not enforce `_meta.antigravity.disabledTools`.                                                                                                         | Install `<gemini-dir>/config/hooks.json` (`PreToolUse` deny hook); it is the active guard.                                                                                                                                                                        |
| Active ACP sessions lose `pi-bridge` after editing `mcp_config.json`                    | Atomic rename detaches Linux single-file bind mounts in running overlay processes.                                                                                    | Drain ACP sessions before editing `<gemini-dir>/config/mcp_config.json`, and keep `pi-bridge` out of that shared file in overlay mode.                                                                                                                            |

### Pi, OpenRouter & deploy/test gotchas

| Symptom / compatibility trap                                                                                                          | Why (short)                                                                                         | How to fix                                                                                                                                                                                                      |
| ------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Expected Pi models missing (or unwanted models listed)                                                                                | YAAT mirrors host `~/.pi/agent/settings.json` `enabledModels` into managed `pi-home/settings.json`. | Update `enabledModels`, reload/restart YAAT, and check `./scripts/yaat-service.sh doctor --json` for `pi_models_filtered`.                                                                                      |
| OpenRouter `:free` / gateway SSE mid-stream drops (`The backend is temporarily unavailable` or `JSON error injected into SSE stream`) | OpenAI SDK drops HTTP status on in-stream SSE errors, so Pi 1.8.0 does 0 retries.                   | Deploy latest YAAT (`pi-transient-retry.mjs` normalizes these for root + child sessions). Keep parallel `:free` subagents to 3–4 to avoid 429 bursts.                                                           |
| `deploy-deferred` stays waiting                                                                                                       | An active turn blocks cutover (and force-deploying from inside the panel kills your own turn).      | Run `./scripts/yaat-service.sh deploy-status --json` to inspect `blockingWorkspaces`, finish/stop them, or cancel with `deploy-cancel`. Only run `deploy --force` from an external shell; never use `pkill -f`. |
| `npm run test:slow` or E2E hangs on Git commit / GPG pinentry                                                                         | Host `commit.gpgsign=true` prompts inside temporary test repositories.                              | Prefix the run with `GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=commit.gpgsign GIT_CONFIG_VALUE_0=false npm run test:slow`.                                                                                            |
| Slow/CI test waits on a lock or hits memory pressure (<= 24 GiB)                                                                      | Slow/Browser/E2E/CI share one per-user lock; parallel workers can spike RAM.                        | Wait for the printed holder PID (or pass `YAAT_TEST_LOCK=0` if intentional), and cap workers with `YAAT_TEST_MAX_WORKERS=2`.                                                                                    |
| Browser tests fail: Chromium executable missing                                                                                       | Playwright browser binaries are not installed by `npm ci`.                                          | Run `npx playwright install chromium` once (add `--with-deps` on Linux if system libraries are missing).                                                                                                        |

## Development and tests

Run from the repository root in a development checkout (not the live installed checkout).

| Task                                               | Command                                                       |
| -------------------------------------------------- | ------------------------------------------------------------- |
| Format check, Oxlint type-aware lint, TS7 check    | `npm run check`                                               |
| Fast usability suite (no Chromium)                 | `npm run test:fast`                                           |
| One Fast file (workspace-relative)                 | `npm run test:fast -w webview -- tests/docs-contract.test.ts` |
| Slow stability, browser geometry, and E2E journeys | `npm run test:slow`                                           |
| Full cross-platform CI suite                       | `npm run test:ci`                                             |
| Build webview then service bundles                 | `npm run build`                                               |

Useful flags: `VERBOSE=1` (detailed Vitest output), `YAAT_TEST_LOCK=0` (bypass local Slow/CI lock), `YAAT_TEST_MAX_WORKERS=2` (reduce parallelism). See [DEPLOY.md](DEPLOY.md#macos-launchd) for macOS service troubleshooting and [DEPLOY.md](DEPLOY.md#immediate-force-deployment--rollback) for recovery details.
