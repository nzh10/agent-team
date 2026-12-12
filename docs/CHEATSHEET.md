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

| Situation                                           | What to run                                                                                    |
| --------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| Code-only update (from inside a YAAT panel session) | Use **Safe deferred deploy** below.                                                            |
| Code-only update, stopped service, or stuck deploy  | Use **Force deploy / rollback** below from an external shell.                                  |
| Dependencies (`package*.json`) changed              | Stop service, back up instance, run `install-deps`, then `deploy --force --verify`.            |
| OS service definition changed (`plist` / `systemd`) | Wait for idle, then run `./scripts/yaat-service.sh install --no-build` from an external shell. |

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

| Task                                      | Command                                                                                                                               |
| ----------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| Service status & recent logs              | `./scripts/yaat-service.sh status` · `./scripts/yaat-service.sh logs -n 80 --no-follow`                                               |
| HTTP check & offline diagnostics          | `./scripts/yaat-service.sh health` · `./scripts/yaat-service.sh doctor --json`                                                        |
| Fast restart (no build, interrupts turns) | `./scripts/yaat-service.sh restart`                                                                                                   |
| Remove OS service (keeps `~/.yaat` data)  | `./scripts/yaat-service.sh uninstall`                                                                                                 |
| Log in to pinned Codex CLI                | `npx codex login` (in the installed checkout)                                                                                         |
| Optional Antigravity ACP setup            | Put `agy` 1.5.28+ on the service `PATH`; run `agy login` or set `GEMINI_API_KEY`. [Guide](DEPLOY.md#optional-antigravity-acp-runtime) |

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

### Antigravity ACP (`agy acp` + bundled ACP provider)

| Symptom / compatibility trap                                                      | Why (short)                                                                                                                                                         | How to fix                                                                                                                                                          |
| --------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Runtime missing or too old                                                        | YAAT resolves the native CLI from its service environment.                                                                                                          | Make `agy` 1.5.28+ available on the service `PATH`; check `./scripts/yaat-service.sh doctor --json`. Remove stale `[pi.acp].binary`.                                |
| ACP login is missing or has changed                                               | YAAT uses native `agy` credentials, not a host Pi login.                                                                                                            | Run `agy login` as the service user (or set `GEMINI_API_KEY` in the service environment), then start a fresh ACP session.                                           |
| ACP panel tools or their guard are missing                                        | They rely on the static stdio bridge and `PreToolUse` hook in the private ACP home.                                                                                 | Check diagnostics and the active release. YAAT generates `state/acp-home/config/`; do not add a host MCP server or hook for the panel.                              |
| Stale models / bogus `xhigh` (e.g. `gemini-4-carbon-xhigh`) or `Unknown model ID` | YAAT runs Pi offline (`PI_OFFLINE=1`), so cached `models-store.json` can go stale; a transient `503 circuit_breaker` on `loadCodeAssist` also hides models briefly. | Refresh the catalog once in online standalone `pi` and sync `~/.yaat/state/pi-home/models-store.json`. If logs show `503 circuit_breaker`, wait a moment and retry. |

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
