import { sharedGeminiSlug } from "../../../shared/models";
import type { QuotaRow } from "./schema";

export const DEFAULT_GEMINI_POOL_PRIORITY = ["antigravity-acp", "google-ai-ultra"] as const;
export type GeminiPool = (typeof DEFAULT_GEMINI_POOL_PRIORITY)[number];
const [AGY, ULTRA] = DEFAULT_GEMINI_POOL_PRIORITY;

const efforts = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
export function geminiEffortLevels(model: string) {
  const slug = sharedGeminiSlug(model);
  if (!slug) return;
  const extended =
    slug === "gemini-4-hydrogen" || (slug === "gemini-4-neon" && model.startsWith(ULTRA));
  return efforts.slice(2, extended ? 6 : 5);
}

export function clampGeminiEffort(model: string, effort?: string, levels?: readonly string[]) {
  const fallback = geminiEffortLevels(model);
  if (!effort || !fallback) return effort;
  const supported = levels ?? fallback;
  if (supported.includes(effort)) return effort;
  return (
    efforts
      .slice(0, efforts.indexOf(effort) + 1)
      .reverse()
      .find((e) => supported.includes(e)) ?? supported[0]
  );
}

export const geminiAgyRow = (r: QuotaRow) =>
  r.provider === AGY && /^gemini(?: models)?$/i.test(r.name.trim());

// One service-wide view of the two physical budgets. Choosing is side-effect free:
// workspace dispatch confirms a physical model before changing the sidebar indication.
export class GeminiPoolRouter {
  private ids = new Set<string>();
  catalogKnown = false;
  private blocked = new Map<
    GeminiPool,
    { until: number; observedAt: number; estimated: boolean }
  >();
  private ultraIneligible = false;
  private active?: GeminiPool;

  constructor(
    private readonly source: {
      priority(): readonly GeminiPool[];
      acpReady(): boolean;
      acpRows(): readonly QuotaRow[];
      changed(): void;
    },
  ) {}

  setModels(models: readonly { id: string; backend?: string }[]) {
    this.catalogKnown = models.some((m) => m.backend === "pi" || m.id.includes("/"));
    const ids = new Set(
      models.map((m) => m.id).filter((id) => id.startsWith(`${ULTRA}/`) || sharedGeminiSlug(id)),
    );
    if (this.ids.size === ids.size && [...ids].every((id) => this.ids.has(id))) return;
    this.ids = ids;
    if (!this.hasUltra) {
      this.ultraIneligible = false;
      this.blocked.delete(ULTRA);
      if (this.active === ULTRA) this.active = undefined;
    }
    this.source.changed();
  }

  private poolFor(model: string): GeminiPool | undefined {
    return model.startsWith(`${ULTRA}/`) ? ULTRA : sharedGeminiSlug(model) ? AGY : undefined;
  }

  private get hasUltra() {
    return [...this.ids].some((id) => id.startsWith(`${ULTRA}/`));
  }

  private deadline(pool: GeminiPool) {
    let until = this.blocked.get(pool)?.until ?? 0;
    if (pool === AGY) {
      // A group summary is a pre-dispatch hint, never proof that a failed input is replayable.
      for (const row of this.source.acpRows())
        if (geminiAgyRow(row))
          for (const w of row.windows)
            if (w.usedPct === 100 && w.resetsAt) until = Math.max(until, w.resetsAt);
    }
    return until;
  }

  select(
    logicalModel: string,
    preferredPhysical?: string,
    allowedPool?: GeminiPool,
  ): { model: string; retryAt?: number } | undefined {
    const slug = sharedGeminiSlug(logicalModel);
    if (!slug) return;
    const now = Date.now();
    let waiting: { model: string; retryAt: number } | undefined;
    const priority = this.source.priority();
    const preferred = priority.find((pool) => `${pool}/${slug}` === preferredPhysical);
    const order = preferred
      ? [preferred, ...priority.filter((pool) => pool !== preferred)]
      : priority;
    for (const pool of order) {
      const model = `${pool}/${slug}`;
      if (
        (allowedPool && pool !== allowedPool) ||
        !this.ids.has(model) ||
        (pool === AGY ? !this.source.acpReady() : this.ultraIneligible)
      )
        continue;
      const retryAt = this.deadline(pool);
      if (retryAt <= now) return { model };
      if (!waiting || retryAt < waiting.retryAt) waiting = { model, retryAt };
    }
    return waiting;
  }

  exhausted(model: string, until: number, estimated = false) {
    const pool = this.poolFor(model);
    if (!pool || !Number.isFinite(until) || until <= Date.now()) return;
    if ((this.blocked.get(pool)?.until ?? 0) <= until)
      this.blocked.set(pool, { until, estimated, observedAt: Date.now() });
    if (this.active === pool) this.active = undefined;
    this.source.changed();
  }

  unavailable(model: string) {
    if (!model.startsWith(`${ULTRA}/`) || this.ultraIneligible) return;
    this.ultraIneligible = true;
    if (this.active === ULTRA) this.active = undefined;
    this.source.changed();
  }

  activated(model: string) {
    const pool = this.poolFor(model);
    if (!pool || this.active === pool) return;
    this.active = pool;
    this.source.changed();
  }

  // Called by the service heartbeat, including when no retrying workspace is left.
  expire(now: number) {
    let changed = false;
    for (const [pool, limit] of this.blocked)
      if (limit.until <= now) {
        this.blocked.delete(pool);
        changed = true;
      }
    if (changed) this.source.changed();
  }

  get acpActive() {
    return this.active === AGY && this.deadline(AGY) <= Date.now();
  }

  ultraRow(): QuotaRow {
    const ready = this.hasUltra && !this.ultraIneligible;
    const limit = this.blocked.get(ULTRA);
    const exhausted = ready && limit && limit.until > Date.now();
    return {
      provider: ULTRA,
      name: "",
      availability: ready ? "available" : "unavailable",
      observedAt: limit?.observedAt ?? 0,
      windows: exhausted
        ? [{ label: "allowance", usedPct: 100, ...(!limit.estimated && { resetsAt: limit.until }) }]
        : [],
      ...(ready && this.active === ULTRA && { active: true }),
    };
  }
}
