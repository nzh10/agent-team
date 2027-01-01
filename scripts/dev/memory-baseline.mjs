// Audit the saved Pi pairs against their historical L1 sources. Never feed judge
// labels, later user corrections or a present-day card snapshot into retrieval.
import { readFileSync } from "node:fs";
import { join } from "node:path";

const root = process.argv[2];
if (!root) throw new Error("Usage: node scripts/dev/memory-baseline.mjs <memory-bench fixtures>");

// Avoid exposing private snippets in parse errors or assertion diffs.
function parse(line) {
  try {
    return JSON.parse(line);
  } catch {
    throw new Error("Invalid archive JSON");
  }
}
function check(ok, field) {
  if (!ok) throw new Error(`Cannot verify archive: ${field}`);
}
function day(value) {
  check(
    typeof value === "string" &&
      /^\d{4}-\d\d-\d\d$/.test(value) &&
      Number.isFinite(Date.parse(value)) &&
      new Date(value).toISOString().startsWith(value),
    "calendar day",
  );
  return value;
}

const cards = readFileSync(join(root, "layer2/full_run/merged_l1_all.jsonl"), "utf8")
  .trim()
  .split("\n")
  .map(parse);
const sources = new Map();
const lastDay = new Map();
for (const row of cards) {
  check(
    row.l1_id &&
      !sources.has(row.l1_id) &&
      row.session_id &&
      typeof row.alma_importable === "boolean" &&
      Array.isArray(row.evidence_lines),
    "L1 source",
  );
  sources.set(row.l1_id, row);
  if (day(row.as_of) > (lastDay.get(row.session_id) ?? "")) lastDay.set(row.session_id, row.as_of);
}
// No heldout query exercises the tail of the archive. Detect incomplete copies here.
check(sources.size === 4044 && lastDay.size === 1324, "L1 inventory");
const read = (name) => parse(readFileSync(join(root, "pi_mem_bench", name), "utf8"));
const queries = read("bench_queries_agnostic.json");
const retrieval = read("bench_retrieval_causal.json");
const run = "runs/astra_v1";
const grades = read(`${run}/judgements_v2.json`);
const heldout = read("bench_heldout_20.json");
check(
  heldout.length === 20 && new Set(heldout.map((c) => c.id)).size === heldout.length,
  "heldout cases",
);

function verifyHits(c, hits) {
  check(hits.length <= 6 && new Set(hits.map((h) => h.id)).size === hits.length, "unique top six");
  for (const hit of hits) {
    const row = sources.get(hit.id);
    check(
      row &&
        row.session_id !== c.session_id &&
        lastDay.get(row.session_id) < c.date &&
        row.as_of === hit.as_of &&
        row.content === hit.content &&
        row.scope_condition === hit.scope_condition,
      "source date, session and text",
    );
  }
}

function result(c, arm, expected) {
  const report = read(`${run}/${c.id}__${arm}/result.json`);
  check(
    report.id === c.id &&
      report.arm === arm &&
      report.date === c.date &&
      report.split === c.split &&
      report.causalVerified === true &&
      report.stopReason === "stop" &&
      report.pulledIds.length === expected.length &&
      report.pulledDates.length === expected.length &&
      expected.every((h, i) => report.pulledIds[i] === h.id && report.pulledDates[i] === h.as_of),
    "pull manifest",
  );
  const matches = grades.filter((g) => g.id === c.id && g.arm === arm && g.split === c.split);
  const grade = matches[0];
  check(
    matches.length === 1 &&
      ["PASS_A", "PARTIAL", "FAIL_B"].includes(grade.verdict) &&
      Number.isSafeInteger(grade.inTok) &&
      grade.inTok === report.inputTokens &&
      Number.isSafeInteger(grade.outTok) &&
      grade.outTok === report.outputTokens,
    "judge and usage",
  );
  return { pass: grade.verdict === "PASS_A", report };
}

const pairs = heldout.map((c) => {
  check(c.split === "heldout" && c.session_id && /^H\d+$/.test(c.id), "case identity");
  const r = retrieval[c.id];
  const query = queries[c.id];
  check(
    query.id === c.id &&
      query.date === c.date &&
      query.split === c.split &&
      query.query &&
      query.query === r.query &&
      r.id === c.id &&
      r.split === c.split &&
      r.date === day(c.date) &&
      cards.filter((row) => row.as_of < c.date && row.session_id !== c.session_id).length ===
        r.n_causal_eligible,
    "strictly earlier pool",
  );
  const raw = r.causal_raw_top6;
  const selected = r.causal_mmr_top6;
  verifyHits(c, raw);
  verifyHits(c, selected);
  const base = result(c, "no_mem", []);
  const pull = result(c, "causal_pull", selected);
  check(
    base.report.provider === pull.report.provider &&
      base.report.model === pull.report.model &&
      base.report.thinking === pull.report.thinking,
    "paired model",
  );
  return { c, base, pull, raw, selected };
});

const sum = (rows, fn) => rows.reduce((n, row) => n + Number(fn(row)), 0);
const metric = (numerator, denominator) => ({ numerator, denominator });
function summarize(rows, turns) {
  const gain = turns.filter((t) => !t.base.pass);
  const guard = turns.filter((t) => t.base.pass);
  const injected = turns.filter((t) => t.selected.length > 0);
  const selected = sum(turns, (t) => t.selected.length);
  return {
    capture: {
      sessions: new Set(rows.map((r) => r.session_id)).size,
      withEvidenceLines: metric(
        sum(rows, (r) => r.evidence_lines.length > 0),
        rows.length,
      ),
      importable: metric(
        sum(rows, (r) => r.alma_importable),
        rows.length,
      ),
      missedFacts: metric(null, null),
    },
    retrieval: {
      sessions: new Set(turns.map((t) => t.c.session_id)).size,
      rawNonempty: metric(
        sum(turns, (t) => t.raw.length > 0),
        turns.length,
      ),
      relevant: metric(null, null),
    },
    allocation: {
      filledSlots: metric(selected, 6 * turns.length),
      selectedFromRawTopSix: metric(
        sum(turns, (t) => t.selected.filter((h) => t.raw.some((x) => x.id === h.id)).length),
        selected,
      ),
    },
    delivery: {
      auditedPulls: metric(
        sum(
          injected,
          ({ pull: { report: r } }) =>
            r.auditOk === true &&
            r.reqAudits.length > 0 &&
            r.reqAudits.every((a) => a.ephOk && a.inputOk) &&
            r.leakCheck.ok,
        ),
        injected.length,
      ),
      statefulReceipts: metric(null, null),
    },
    feedback: { unknownPairs: metric(turns.length, turns.length), helpful: metric(null, null) },
    utilityCost: {
      gain: metric(
        sum(gain, (t) => t.pull.pass),
        gain.length,
      ),
      guard: metric(
        sum(guard, (t) => t.pull.pass),
        guard.length,
      ),
      extraInputTokens: metric(
        sum(turns, (t) => t.pull.report.inputTokens - t.base.report.inputTokens),
        turns.length,
      ),
      extraOutputTokens: metric(
        sum(turns, (t) => t.pull.report.outputTokens - t.base.report.outputTokens),
        turns.length,
      ),
    },
  };
}

const months = new Set([
  ...cards.map((r) => r.as_of.slice(0, 7)),
  ...pairs.map((t) => t.c.date.slice(0, 7)),
]);
const byMonth = Object.fromEntries(
  [...months].sort().map((m) => [
    m,
    summarize(
      cards.filter((r) => r.as_of.startsWith(m)),
      pairs.filter((t) => t.c.date.startsWith(m)),
    ),
  ]),
);
console.log(JSON.stringify({ total: summarize(cards, pairs), byMonth }, null, 2));
