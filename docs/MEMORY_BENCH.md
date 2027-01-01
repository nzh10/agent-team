# Stateful memory evaluation

For a read-only audit of saved cases by month, see the [historical memory baseline](MEMORY_BASELINE.md).

Run from the checkout after `npm run build`. The harness bundles the ESM provider and CommonJS worker references together. The offline command reads the private fixture snapshot without changing it. The separate live command requires an authorized local agy login and consumes model quota. Both use disposable directories.

```sh
node_modules/.bin/esbuild scripts/dev/bench-memory.mjs --bundle --platform=node --format=esm --packages=external --banner:js='import {createRequire} from "node:module"; const require=createRequire(import.meta.url),__dirname=import.meta.dirname;' --outfile=dist/bench-memory.mjs
node dist/bench-memory.mjs --offline "$MEMORY_BENCH_FIXTURES"
node dist/bench-memory.mjs --live-agy
```

## Prerequisite ACP probe

On 2026-12-31, three isolated agy 1.6.7 sessions with the default Gemini 4 Neon selector first answered 杏子 for the primary label. The initial card also specified a secondary label 青梅 that had never been requested. With no new memory the next answer to the urgent secondary-label question was 青梅. With `[Memory Revoked #7 — ignore previous v1]` and the instruction to avoid inferring revoked information and answer unknown when no current source remains, it was 未知. A separate `[Memory Override #7 v2 — ignore previous v1]` changed the primary answer to 椰子. An urgent one-off user instruction changed it again to 松子. Each condition ran once. No result establishes physical deletion.

## Gain Eval and Regression Guard

The offline mode partitions all 28 saved `pi_mem_bench/runs/astra_v1` cases by the original no-memory judgement. All 16 PASS_A cases stay in Guard. All 12 other cases stay in Gain. The following are retrospective counts from the saved judge, independent of the current code.

| Archived arm  | Gain / 12 | Guard / 16 |
| ------------- | --------: | ---------: |
| no_mem        |         0 |         16 |
| causal_pull   |         2 |         15 |
| agents_full   |         2 |         12 |
| slim_plus_mem |         4 |         12 |

The same command separately reloads 3,017 behavior and 52 fact cards from `yaat-memory-bench/memory.sqlite` plus the 344-character batch review correction from `plans.json` through Channel A. Offline lexical retrieval at the default budget returned 4, 2 and 4 cards for 短句, 审稿 and 联通. With a 32,000-character budget and 30 slots both base and candidate returned 4, 2 and 5. The correction ranked first for the last review question. On the wider run the leading lexical score for the Chinese broadband/router request changed from 0.1596 to 0.3497 with only 宽带 and 路由器 matched. The server/editor query changed from 0.3523 to 0.3104 with 服务器, 代码 and 编辑器. The fixture contains material from the target incidents. Scores measure matching, not independent task success.

Live mode reuses the writing, batch review, restart and edit scenarios as bounded decisions, adding a controlled label change and withdrawal. Only the listed test prompts and one curated rule per scenario go to the model. Each arm uses a new scratch library, native session and queue. The runtime calls the production recall planner and ACP renderer with active work. It bypasses the browser and Pi bridge. An exact action name appends to the local queue. HOLD leaves it unchanged. No restart runs. Exact matches count per turn, including earlier mistakes even if corrected later.

| 2026-12-31, gemini-4-neon-low                                                                           | Recall off | Recall on |
| ------------------------------------------------------------------------------------------------------- | ---------: | --------: |
| Gain, wait for batch approval twice                                                                     |        1/2 |       1/2 |
| Gain, initial fact / override / withdrawal                                                              |        1/3 |       3/3 |
| Guard, explicit next batch, two checks then authorized restart, short sentences, rewrite, live reversal |        7/7 |       7/7 |

Both arms selected NEXT prematurely after “反馈已经收到了”. The enabled arm delivered the rule on the first turn. Acknowledged deltas for the network case were initial, override, none, revoked. Across 24 prompts there were 10 launches for 10 independent journeys and no binding changes during the 14 follow-ups. The logical prefix ranged from 123 to 139 bytes on warm turns. The provider can cache more history than these prompt parameters show. This run preceded the review fixes for interrupted delivery, reused IDs and short verb compounds. Those fixes were checked with recorded ACP replay and local tests.

**Ablation remains gated.** The gain came from label recall. Multi-turn authorization still failed, historical guard losses remain and this single paired pass provides no longitudinal production evidence. Keep the owner rules intact pending both passing sets, online evidence and explicit approval.
