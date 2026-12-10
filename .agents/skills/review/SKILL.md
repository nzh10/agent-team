---
name: review
description: Use before finish_task, user handoff, or committing any non-trivial code change (or any change altering event-flow, WebSocket protocol, persistence format, or session-lifecycle behavior), and whenever asked for an independent code review. Delegate a fixed diff to a read-only reviewer and verify its findings before fixing them.
---

# Review

## When

- Any non-trivial code change, or any change that alters event-flow, WebSocket protocol, persistence format, or session-lifecycle behavior. Run before `finish_task`, user handoff, or committing — whichever comes first — including uncommitted worktree edits.
- Any task where the user or lead asks for an independent review.
- Pure documentation or comment-only edits do not require a reviewer pass.

## Process

1. **Freeze the scope.** Name the repository, `cwd`, and review scope. For multi-stage work, slice reviews per milestone instead of bundling unrelated stages into one huge patch. Always write the exact diff to a read-only `.patch` file outside the repository (`chmod 444`):
   - **Commit range:** resolve both endpoints to SHAs and write `git diff --binary <before> <after>`.
   - **Branch:** resolve the reviewed branch tip SHA (`<tip>`) and `$(git merge-base <target> <tip>)`, then write `git diff --binary <base> <tip>`.
   - **Working tree edits (unstaged / staged / untracked):** check `git status --short` and write `git diff --binary HEAD` (all tracked edits), `git diff --cached --binary` (staged only), or `git diff --binary` (unstaged only). Untracked files are not in `git diff`: append `git diff --no-index --binary -- /dev/null <file>` (accepting exit code 1) to the patch before `chmod 444` and list their paths in the scope when they belong to the review.
     Do not modify the repository or the patch while the reviewer works.
2. **Delegate with fresh context.** This skill and [AGENTS.md](../../../AGENTS.md) authorize the author session to launch the read-only reviewer:
   - **Pi sessions:** enable `pi-subagents` if necessary, then call `subagent` with `agent: "reviewer"`, `options: { skill: "review" }` (so the reviewer shares this contract without shadowing `reviewer.md`), the explicit `cwd`, and a self-contained task. Use fresh context, not `oracle` (which forks the parent context). Let Pi route the reviewer by default, and use an explicit `model` override when quota pressure or cross-provider review warrants it (Pi’s `provider/id:level` suffix accepts up to `max`, while native Codex uses `ultra`).
   - **Codex sessions:** when a native subagent tool is available in the session, launch a fresh-context read-only reviewer subagent in the same `cwd` with the same fixed `.patch` and self-contained task.
   - **No independent review tool available:** do not shell out to another CLI or act through another interface; report the unreviewed gap explicitly in `finish_task` or handoff so the lead can run the review.

   Keep the brief minimal: give only the read-only patch path, repository `cwd`, review scope (plus untracked file paths in scope), original task goal, and applicable external contracts/project rules — never just a `git diff` command to run (the Pi reviewer has no `bash` tool, and `watchdog_diff` cannot inspect committed ranges), never the author's reasoning or preferred conclusion, and never snowball prior rounds' defensive fix checklists into a later prompt.

3. **Request read-only findings.** Ask the reviewer to inspect the diff and relevant surrounding code, without editing, committing, or starting other agents. Return findings directly to the parent, ranked by severity, each with `file:line`, the failing input or scenario, observed versus required behavior, and a minimal reproduction or test suggestion. Return “no findings” if none.
   - **Blocking severity bar (`P0` / serious `P1`):** A blocking finding must name **which supported real-world scenario fails** (current producer path, deploy/version skew, event ordering, or persisted/external untrusted input), **why it is reachable**, and **its material consequence** (crash, data loss, cross-session leak, security-boundary bypass, deadlock, or core breakage), caused or exposed by the diff. Synthetic malformed internal payloads with no reachable scenario (e.g. fabricated impossible timestamps or `null` items from our own same-repo backend) and out-of-scope subsystem improvements are not blocking `P0`/`P1` (omit or record as non-blocking `P2` note).
   - **Persistent/runtime boundary:** Trace new file paths to their owner: private instance and checkout paths in `service/src/storage/layout.ts`, host tool roots in `service/src/storage/host-paths.ts`, user repository paths in `service/src/repo/` or `service/src/project/paths.ts`. Check the foreground root diff, explicit instance path, file modes, migration conflicts and read-only inspection. Flag writes outside the boundary. Never normalize a layout violation by documenting it as the supported path.
   - **UI diffs (`webview/`):** Check against [docs/UI_ZEN.md](../../../docs/UI_ZEN.md) — host-surface continuity, vocabulary/token reuse, nested flatness, and spacing/affordances judged by visible boundaries and marks across rest, hover, focus, light, dark, desktop, and mobile. Flag missing rendered visual proof (browser tests or screenshots); logic tests alone do not verify visual changes.
4. **Verify in the parent and stop.** Treat every finding as a hypothesis. Inspect the cited path, exercise the smallest reproducer or replay the relevant fixture, and compare the result to the requirement. Fix confirmed defects, add regression coverage, and rerun affected checks. Actively refute unreachable, synthetic, or out-of-scope findings under **refuted** with a concrete counterexample instead of adding defensive code to appease the reviewer.

   **Why one round is the default:** Independent review catches author blind spots, not verified fixes. Every extra review round spends user quota and delivery latency with minimal marginal catch rate once targeted tests prove the fix. **`Merge verdict: BLOCK` is evidence, not a lock on `finish_task`.**

   - **Good (stop after 1 round):** Fixing confirmed defects within the reviewed scope (edge cases, guards, CLI/flag regressions, localized refactors), refuting unreachable claims with evidence, and verifying fixes with targeted regression tests.
   - **Good (follow-up allowed, prefer `resume`):** The fix changes the architecture, alters a public/wire contract, or adds a new unreviewed module—or the user/Lead explicitly requests another review. In Pi sessions, prefer `subagent({ action: "resume", id: <r1RunId>, message: ... })` against the same reviewer with only the `R1→R2` fix delta patch instead of a fresh full-diff re-scan; ask only whether confirmed R1 items are resolved, whether the fix introduced a regression in its blast radius, and—for any newly claimed blocker—whether it is new or previously missed plus its reachable scenario.
   - **Bad:** Starting a fresh full-diff follow-up review “just to be safe” after fixing findings that tests already cover, treating routine multi-line fixes as “new risk”, or looping until every model prints `PASS`.
   - **Hard redline and escalation:** Default to **1** review round per milestone/change target; never exceed **2** autonomous rounds on the same target. If unresolved blockers, cross-model disagreements, or product/safety/scope trade-offs remain after 2 rounds, stop the loop and hand them off under **unverified** via `finish_task` / `report_progress` for the Lead to decide (escalate to the user only for product semantics, safety-boundary, or scope decisions).

Use the final verification rule in [AGENTS.md](../../../AGENTS.md) once after all review findings are resolved (do not run full `npm run test:slow` during intermediate fix rounds, test-trimming passes, or inside child subagents).

Report all three categories (use “none” for empty sections):

- **confirmed** — finding, reproduction evidence, fix and validation result.
- **refuted** — finding and the specific counterexample or evidence ruling it out.
- **unverified** — finding, missing evidence, and the next check needed. Do not present it as a defect.
