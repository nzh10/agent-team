# Historical memory baseline

The archived Pi pull improved **0 of 7** previously unsuccessful heldout answers and preserved **13 of 13** successes. It added 27,296 input tokens across 20 pairs. These observations constrain the saved arm and judge only. No production hybrid threshold, centering policy or serial gate has been evaluated on this cohort.

## Reproduce the chronological cohort

```sh
node scripts/dev/memory-baseline.mjs "$MEMORY_BENCH_FIXTURES"
```

Use the private fixture root described in [the benchmark guide](MEMORY_BENCH.md). The checkout excludes those files. The command only reads files and emits aggregate JSON. It requires neither a build nor a model. The external snapshot contains the following inputs.

- `layer2/full_run/merged_l1_all.jsonl` supplies L1 cards and source dates.
- `pi_mem_bench/bench_heldout_20.json`, `bench_queries_agnostic.json` and `bench_retrieval_causal.json` supply the fixed cases, query rewrites and ranked lists. The saved rewrite generator takes up to three pre-answer user messages, each truncated to 700 characters.
- `pi_mem_bench/runs/astra_v1/` supplies `judgements_v2.json` and both `no_mem` and `causal_pull` result manifests for each case. Keep all 20 comparisons across 19 sessions, including partial answers. Exclude five development cases, three environment probes and both arms with instruction snapshots of uncertain historical availability.

For each query, count only L1 rows dated strictly before the case day outside the target session. Check this count against the saved eligible count. Match raw and diversified hits back to L1 text, scope and date. Reject either list if a source session has **any** L1 row on or after the case day or belongs to the query session. Earlier sessions can inform later decisions. Check the saved rewritten query, ordered pull IDs and dates, paired model and usage before scoring. Mismatches abort the report.

This walk-forward audit uses recorded evidence dates. Original ingestion timestamps, the complete rejected pool and historical index builds are unavailable. The checks cover the exposed lists and eligible counts. They cannot establish point-in-time production availability. The command never rebuilds ranks with future cards, tunes against heldout judgements or counts subsequent pushback as query text.

### Monthly results

Months follow the source `as_of` or case date in 2026. A session spanning months can appear in multiple rows. A dash means no observations, equivalent to a zero denominator. JSON `null` means unobserved. Preserve those distinctions when comparing runs.

| Month | L1 rows | Source sessions | Pairs | Selected also in raw top six | Gain | Guard | Input token change |
| ----- | ------: | --------------: | ----: | ---------------------------: | ---: | ----: | -----------------: |
| Mar   |      45 |              15 |     0 |                            — |    — |     — |                  — |
| Apr   |      17 |               6 |     0 |                            — |    — |     — |                  — |
| May   |      46 |              16 |     0 |                            — |    — |     — |                  — |
| Jun   |      70 |              23 |     0 |                            — |    — |     — |                  — |
| Jul   |      72 |              32 |     0 |                            — |    — |     — |                  — |
| Aug   |     404 |             189 |     4 |                        12/24 |    — |   4/4 |             +5,348 |
| Sep   |     185 |              65 |     7 |                        23/42 |  0/1 |   6/6 |             +8,971 |
| Oct   |     135 |              36 |     6 |                        24/36 |  0/5 |   1/1 |             +8,356 |
| Nov   |     313 |             104 |     3 |                        11/18 |  0/1 |   2/2 |             +4,621 |
| Dec   |   2,757 |             846 |     0 |                            — |    — |     — |                  — |
| Total |   4,044 |           1,324 |    20 |                       70/120 |  0/7 | 13/13 |            +27,296 |

### Metric definitions

| Family           | Measured numerator / denominator                                                                                                                                                   | Unknowns and limits                                                                                      |
| ---------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| Capture          | Rows with evidence pointers 4,044/4,044. Marked importable 4,043/4,044.                                                                                                            | Missing facts need independently labeled source opportunities. A pointer alone cannot verify accuracy.   |
| Retrieval        | Cases returning at least one raw hit 20/20.                                                                                                                                        | Relevance and recall need a gold set per query.                                                          |
| Allocation       | Filled slots 120/120. Selected cards also in raw top six 70/120.                                                                                                                   | Historical six-slot reranking differs from current framed selection. Overlap says nothing about utility. |
| Delivery         | Pulls passing every saved provider-request content check and transient-message audit 20/20 nonempty pulls.                                                                         | Stateful carry, override, revocation and actual model use are unknown.                                   |
| Feedback         | Pairs lacking linked card feedback 20/20.                                                                                                                                          | All six event labels remain unknown. Judge scores and silence supply no positive labels.                 |
| Utility and cost | Pull `PASS_A` among baseline nonpasses (Gain) and passes (Guard). Sum of pull minus baseline token counts per pair, +27,296/20 input including cached tokens and −1,223/20 output. | No monetary or latency inference. A repeated session limits independence.                                |

## Separate reference experiments

The following are archived aggregates, **excluded from the chronological totals**. Their static corpora, task construction and endpoints differ. The source names below identify the external reports for manual verification. Temporary directories may expire. Rerunning the command above never launches these experiments.

- [Stateful benchmark](MEMORY_BENCH.md). All 28 saved Pi cases, including development and probes, gave causal pull Gain 2/12 and Guard 15/16. In the separate ACP queue test both arms waited correctly on 1/2 batch decisions. Label changes and withdrawal scored 1/3 off and 3/3 on, with 7/7 guards in each arm.
- `yaat-memory-bench/findings.md` and `summary.json` cover 43 Pi sessions and 35 native Codex turns across 15 threads. Dynamic-only Pi restarted prematurely in 2/2 journeys, versus 0/2 with no memory and 0/2 with a targeted rule added. Native Codex retrieved a secondary fact on 4/4 probes after clearing the active set. Explicit invalidation yielded unknown on 2/2 first probes and 2/2 follow-ups. These probes test behavior, with physical erasure unmeasured.
- `yaat-mem-replay-*/artifacts/` reports 4,091/4,807 lexical queries with hits. The older two-stage policy overflowed on 1,381/4,091 stateful and 604/4,091 stateless projections. Reranking cascaded on 648/4,942 deletion trials. Prior deliveries displaced fresh cards on 1,977/4,651 warm turns, including 56/88 post-import, and starved 335/4,651 warm turns. The snapshot postdates 4,715/4,807 queries. Even after import, 20/89 nonempty turns matched extractions created later. On 20/27 nonempty live hybrid turns the lexical replay shared no injected cards.
- `yaat-memory-math.*/geometry.json` measures card-as-query exposure. Raw vectors retrieved self first on 2,996/2,996 probes. The count with no incoming neighbor slots fell from 190/2,996 to 151/2,996 in a centered control. Real query relevance and task improvement remain unknown.

### Selection experiments

Compare arms within each row. The pilot and A2/A3 used controlled prompts. A4 included ranker-driven replacements. Reused cases, answer permutations and stability repeats add no independent observations.

| Source                                    | Archived outcome                                                                                                                                                                                                                                                                                   |
| ----------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `selection-evidence-flash-pilot`          | Correct with five cards, added redundant, useful or wrong-scope card respectively 37/48, 37/48, 48/48 and 37/48.                                                                                                                                                                                   |
| `selection-evidence-flash-a2`             | One lure in 480 responses. Long natural distractor 47/48 correct, nine other arms 48/48 each. The same-order follow-up in `yaat-a2-f402.*/report.md` did not reproduce the error.                                                                                                                  |
| `selection-evidence-flash-a2-long`        | Zero lures in 48 responses. Each of three arms scored 16/16. Removing relevant early history in `yaat-a2-history.*/report.md` led to 14/16 unscoped and 7/16 scoped lure choices. The revised prompts may lack a decisive clue.                                                                    |
| `selection-evidence-a3`                   | Across 50 families, correct with neither source, instructions, memory or both respectively 71/100, 84/100, 92/100 and 100/100. Adding a target card to instructions and background cards in `yaat-a3-onecard.*/report.md` improved 0/20 covered, 7/20 preference and 8/20 complementary decisions. |
| `yaat-a4-eval-*/results/summary-all.json` | Original, empty and replacement scored 13/13 each on derived twins, 60/60 each on general-prior controls and 40/60, 40/60, 50/60 on constructed personalized rules. The cascade subset fell from 10/10 to 0/10 on replacement. These strata do not estimate live prevalence.                       |

For a future comparison, freeze candidate policies before scoring a later untouched period. Use only card versions and events available at decision time, keep the same cases across arms, and report missing evidence separately. Require actual hybrid candidates, linked receipts, paired task outcomes and cost before inferring an improvement. Report one-off feedback and session blocks separately from content, scope, age and usefulness judgements.
