import type { DatabaseSync, SQLOutputValue } from "node:sqlite";
import type { UsageFilters, UsageOverview } from "../../../shared/usage";
import { readWorkspaceMetadata } from "../workspace/state";
import { withUsageSnapshot } from "./ledger";
import { modelFamily } from "./pricing";
import { isValidUsageFilterValue } from "./request";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

function validateWindow({ since, until }: UsageFilters) {
  const valid = [since, until].every(
    (value) => Number.isFinite(value) && Number.isFinite(new Date(value).getTime()),
  );
  if (!valid || since >= until || until - since > 90 * DAY)
    throw new RangeError("Usage window must be positive and at most 90 days");
}

function filter(q: UsageFilters) {
  // A NULL timestamp has no position in a dated view and is excluded by the range.
  const where = ["u.timestamp < ?", "u.timestamp >= ?", "u.unit = 'inference'"];
  const args: (number | string)[] = [q.until, q.since];
  const match = (expression: string, value: string | undefined) => {
    if (value === undefined) return;
    where.push(`${expression} = ?`);
    args.push(value);
  };
  const contains = (value: string | undefined, ...expressions: string[]) => {
    if (value === undefined) return;
    where.push(`(${expressions.join(" OR ")})`);
    args.push(...expressions.map(() => value.toLowerCase()));
  };
  contains(q.model, "usage_contains(json_extract(u.fact,'$.model'), ?)");
  if (q.channel !== undefined) {
    if (!isValidUsageFilterValue(q.channel)) throw new RangeError("Invalid channel filter");
    where.push("json_type(u.fact,'$.channel') = 'text' AND json_extract(u.fact,'$.channel') = ?");
    args.push(q.channel);
  }
  match("u.source", q.source);
  contains(
    q.session,
    "usage_contains(u.session, ?)",
    "usage_contains(json_extract(u.fact,'$.piSessionId'), ?)",
  );
  match("json_extract(u.fact,'$.turnId')", q.turn);
  match(resolvedWorkspace, q.workspaceId);
  contains(
    q.workspace,
    `usage_workspace_matches(${factWorkspace}, ?)`,
    `EXISTS (
    SELECT 1 FROM usage_workspace w WHERE ${workspaceBinding} AND usage_workspace_matches(w.workspace, ?)
  )`,
  );
  return { where, args };
}

// SQLite can use the chronological index or the narrower session/time index.
const observations = "observations AS u";
const receipts = "LEFT JOIN receipts AS r USING(source,session,id)";
const factWorkspace = "json_extract(u.fact,'$.workspaceId')";
const workspaceBinding = "w.source=u.source AND w.session=u.session";
// Explicit ownership wins. Only a unique native binding can attribute an otherwise unlinked fact.
const resolvedWorkspace = `coalesce(${factWorkspace}, (SELECT min(w.workspace) FROM usage_workspace w
  WHERE ${workspaceBinding} HAVING count(*) = 1))`;

export function availableChannels(db: DatabaseSync): string[] {
  return db
    .prepare(
      `SELECT json_extract(fact, '$.channel') AS channel FROM observations
       WHERE unit = 'inference'
         AND json_type(fact, '$.channel') = 'text'
         AND json_extract(fact, '$.channel') != ''
       GROUP BY channel ORDER BY count(*) DESC, channel ASC`,
    )
    .all()
    .map((row) => String(row.channel))
    .filter(isValidUsageFilterValue);
}

function registerFilters(db: DatabaseSync, workspaceNames: ReadonlyMap<string, string>) {
  const contains = (value: SQLOutputValue, needle: SQLOutputValue) =>
    typeof value === "string" && value.toLowerCase().includes(String(needle));
  db.function("usage_contains", { deterministic: true }, (value, needle) =>
    Number(contains(value, needle)),
  );
  db.function("usage_workspace_matches", { deterministic: true }, (id, needle) =>
    Number(
      contains(id, needle) ||
        (typeof id === "string" && contains(workspaceNames.get(id) ?? null, needle)),
    ),
  );
}

function readWorkspaceNames(baseDir: string): Map<string, string> {
  const names = new Map<string, string>();
  for (const { id, name } of readWorkspaceMetadata(baseDir)) {
    if (typeof name === "string" && name) names.set(id, name);
  }
  return names;
}

const input = "json_extract(u.fact,'$.input')";
const cacheRead = "json_extract(u.fact,'$.cacheRead')";
const cacheWrite = "json_extract(u.fact,'$.cacheWrite')";
const output = "json_extract(u.fact,'$.output')";
const prompt = `(${input} + ${cacheRead} + ${cacheWrite})`;
const sums = `total(${input}) AS input, total(${cacheRead}) AS cacheRead,
  total(${cacheWrite}) AS cacheWrite, total(${output}) AS output`;

const rankSums = `total(${prompt} + ${output}) AS tokens, count(*) AS calls,
  total(${cacheRead}) AS cacheRead, total(${prompt}) AS prompt`;
const tokenKeys = ["input", "cacheRead", "cacheWrite", "output"] as const;
const rankTotals = (row: Record<string, SQLOutputValue>) => ({
  tokens: Number(row.tokens),
  calls: Number(row.calls),
  cacheRead: Number(row.cacheRead),
  prompt: Number(row.prompt),
});

export function overview(baseDir: string, q: UsageFilters): UsageOverview {
  validateWindow(q);
  const { where, args } = filter(q);
  const workspaceNames = readWorkspaceNames(baseDir);
  return withUsageSnapshot(baseDir, (db) => {
    registerFilters(db, workspaceNames);
    db.function("usage_model_family", { deterministic: true }, (value) =>
      typeof value === "string" ? modelFamily(value) : null,
    );
    const modelFamilySql = "usage_model_family(json_extract(u.fact,'$.model'))";
    const bucketMs = q.granularity === "hour" ? HOUR : DAY;
    const selection = `WHERE ${where.join(" AND ")}`;
    const totals = db
      .prepare(
        `
      SELECT count(*) AS count, ${sums}, count(*) FILTER (WHERE ${prompt} > 0) AS promptBearing,
        count(*) FILTER (WHERE r.dated IS NULL AND (priceKind='unpriced' OR priceUsd IS NULL)) AS unpriced,
        sum(CASE WHEN r.dated IS NOT NULL THEN r.usd WHEN priceKind='reported' THEN priceUsd END) AS reported,
        sum(priceUsd) FILTER (WHERE r.dated IS NULL AND priceKind='channel-estimate') AS channelEstimate,
        sum(priceUsd) FILTER (WHERE r.dated IS NULL AND priceKind='api-equivalent') AS apiEquivalent
      FROM (
        SELECT u.*, json_extract(u.fact,'$.price.kind') AS priceKind,
          json_extract(u.fact,'$.price.usd') AS priceUsd
        FROM ${observations} ${selection}
      ) AS u ${receipts}
    `,
      )
      .get(...args)!;

    const ranking = db
      .prepare(
        `
      SELECT ${modelFamilySql} AS model, ${rankSums}
      FROM ${observations} ${selection} GROUP BY model ORDER BY tokens DESC, model LIMIT 6
    `,
      )
      .all(...args)
      .map((row) => ({ model: row.model === null ? null : String(row.model), ...rankTotals(row) }));

    const sessionRanking = db
      .prepare(
        `
        SELECT ${resolvedWorkspace} AS workspaceId, ${rankSums}
        FROM ${observations} ${selection} GROUP BY workspaceId HAVING workspaceId IS NOT NULL
        ORDER BY tokens DESC, workspaceId LIMIT 6
      `,
      )
      .all(...args)
      .map((row) => {
        const workspaceId = String(row.workspaceId);
        const workspaceName = workspaceNames.get(workspaceId);
        return { workspaceId, workspaceName, ...rankTotals(row) };
      });

    const families = new Set(ranking.map(({ model }) => model));
    const buckets = new Map<number, UsageOverview["trend"][number]>();
    const grouped = db.prepare(`
      SELECT floor(u.timestamp / ${bucketMs}) * ${bucketMs} AS bucket, ${modelFamilySql} AS model, ${sums}
      FROM ${observations} ${selection} GROUP BY bucket,model ORDER BY bucket,model
    `);
    for (const row of grouped.iterate(...args)) {
      const start = Number(row.bucket);
      let bucket = buckets.get(start);
      if (!bucket) {
        const iso = new Date(start).toISOString();
        bucket = {
          day: q.granularity === "hour" ? iso.replace(".000Z", "Z") : iso.split("T")[0],
          ...(Object.fromEntries(tokenKeys.map((key) => [key, 0])) as Pick<
            UsageOverview["trend"][number],
            (typeof tokenKeys)[number]
          >),
          prompt: 0,
          models: [],
          other: 0,
        };
        buckets.set(start, bucket);
      }
      const model = row.model === null ? null : String(row.model);
      let tokens = 0;
      for (const key of tokenKeys) {
        const n = Number(row[key]);
        bucket[key] += n;
        tokens += n;
      }
      if (families.has(model)) bucket.models.push({ model, tokens });
      else bucket.other += tokens;
    }

    const trend = [...buckets.values()];
    for (const bucket of trend) bucket.prompt = bucket.input + bucket.cacheRead + bucket.cacheWrite;
    const amount = (key: string) => (totals[key] === null ? null : Number(totals[key]));
    return {
      count: Number(totals.count),
      input: Number(totals.input),
      cacheRead: Number(totals.cacheRead),
      cacheWrite: Number(totals.cacheWrite),
      output: Number(totals.output),
      promptBearing: Number(totals.promptBearing),
      unpriced: Number(totals.unpriced),
      costs: {
        reported: amount("reported"),
        "channel-estimate": amount("channelEstimate"),
        "api-equivalent": amount("apiEquivalent"),
      },
      trend,
      ranking,
      sessionRanking,
      availableChannels: availableChannels(db),
    };
  });
}
