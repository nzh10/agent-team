import { SleepSection } from "./SleepSection";
import { useId, useState } from "react";
import type {
  EmbedderRuntimeStatus,
  MemoryJobSummary,
  MemorySettings,
  MemoryStats,
  RetrievalMode,
  RetrievalSandboxResponse,
} from "../../../shared/memory";
import { Icon } from "../ui/Icon";
import { Select } from "../ui/Select";
import "./LibraryTools.css";
import { runSandboxSearch } from "./api";
import {
  BrowserNote,
  ProjectScope,
  PromptPreview,
  Disclosure,
  ErrorBanner,
  SectionHeader,
  humanCategoryLabel,
} from "./primitives";

export function SandboxTab({
  settings,
  ready,
  stats,
  embedder,
  embeddingJob,
  checkingCoverage,
  cardRevision,
  canIndex,
  onIndex,
}: {
  settings: MemorySettings | null;
  ready: boolean;
  stats: MemoryStats | null;
  embedder: EmbedderRuntimeStatus | null;
  embeddingJob: MemoryJobSummary | null;
  checkingCoverage: boolean;
  cardRevision: number;
  canIndex: boolean;
  onIndex: () => void;
}) {
  const [lastTurn, setLastTurn] = useState("");
  const [recentText, setRecentText] = useState("");
  const modeId = useId();
  const [mode, setMode] = useState<RetrievalMode>("auto");
  const [running, setRunning] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<RetrievalSandboxResponse | null>(null);
  const [expandedPromptId, setExpandedPromptId] = useState<string | null>(null);

  const execute = async () => {
    if (running || !lastTurn.trim()) return;
    setRunning(true);
    setResult(null);
    setError(null);
    setExpandedPromptId(null);
    try {
      const recentTurns = recentText
        .split("\n")
        .map((s) => s.trim())
        .filter(Boolean);
      const res = await runSandboxSearch({
        lastUserTurn: lastTurn.trim(),
        ...(recentTurns.length ? { recentTurns } : {}),
        mode,
      });
      setResult(res);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Retrieval sandbox failed.");
    } finally {
      setRunning(false);
    }
  };

  return (
    <div className="mem-tab-stack mem-tool">
      <section className="mem-surface">
        <div className="mem-query">
          <input
            type="text"
            className="mem-input"
            value={lastTurn}
            onChange={(e) => setLastTurn(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.nativeEvent.isComposing) void execute();
            }}
            aria-label="Latest user turn"
            placeholder="Test what memories would recall…"
          />
          <button
            type="button"
            className="btn-primary mem-btn-sm"
            disabled={!ready || running || !lastTurn.trim()}
            onClick={() => void execute()}
          >
            <Icon name="search" />
            {running ? "Searching…" : "Run"}
          </button>
        </div>
        <p className="mem-footnote">
          Searches all projects without session blocks.
          {settings?.embedderMode === "openai-compatible" &&
            mode !== "fts" &&
            ` Sends query text to ${settings.openaiCompatible.baseUrl} (${settings.openaiCompatible.model}).`}
        </p>
        <Disclosure icon="sliders" label="Conversation and mode">
          <label className="mem-field">
            <span className="mem-field-label">
              Recent conversation turns (optional, one per line)
            </span>
            <textarea
              className="mem-textarea"
              rows={2}
              value={recentText}
              onChange={(e) => setRecentText(e.target.value)}
              placeholder="Add earlier messages…"
            />
          </label>

          <div className="mem-field">
            <label className="mem-field-label" htmlFor={modeId}>
              Mode
            </label>
            <Select
              id={modeId}
              value={mode}
              options={[
                { value: "auto" as const, label: "Auto (Hybrid)" },
                { value: "fts" as const, label: "Offline text only" },
                { value: "vector" as const, label: "Vector only" },
              ]}
              onChange={setMode}
            />
          </div>
        </Disclosure>
      </section>

      {error && <ErrorBanner message={error} />}

      {result && (
        <section className="mem-surface">
          <SectionHeader icon="search" title="Results" />
          <div className="mem-sandbox-meta tnum">
            <span className="mem-pill">
              <Icon name={result.meta.effectiveMode === "fts" ? "outline" : "search"} />
              {result.meta.effectiveMode === "hybrid"
                ? "Hybrid"
                : result.meta.effectiveMode === "vector"
                  ? "Vector"
                  : "Offline text"}
            </span>
            <span>
              {result.hits.length} {result.hits.length === 1 ? "card" : "cards"}
            </span>
            <span>
              {result.meta.usedChars.toLocaleString()} / {result.meta.budgetChars.toLocaleString()}{" "}
              chars
            </span>
            <span>{result.meta.durationMs.toFixed(1)} ms</span>
          </div>

          {result.meta.fallbackReason && (
            <p className="mem-footnote">{result.meta.fallbackReason}</p>
          )}

          {result.hits.length === 0 ? (
            <BrowserNote role="status">
              {result.meta.suppressedByThreshold
                ? "No memories recalled — query stayed below the relevance threshold."
                : "No matching active memories found for this query."}
            </BrowserNote>
          ) : (
            <div className="mem-hit-list">
              {result.hits.map((hit, idx) => {
                const pct = Math.min(100, Math.round(hit.finalScore * 100));
                const showPrompt = expandedPromptId === hit.card.id;
                return (
                  <article key={hit.card.id} className="mem-hit-card">
                    <div className="mem-hit-head">
                      <span className="mem-hit-rank tnum">#{idx + 1}</span>
                      {hit.card.title && <span className="mem-card-title">{hit.card.title}</span>}
                      <ProjectScope card={hit.card} />
                      <span className="mem-pill">{humanCategoryLabel(hit.card.category)}</span>
                      <span className="mem-hit-score tnum">{hit.finalScore.toFixed(3)}</span>
                    </div>

                    <div className="mem-score-bar" aria-hidden="true">
                      <span style={{ width: `${pct}%` }} />
                    </div>

                    <p className="mem-hit-body">{hit.card.content}</p>

                    <div className="mem-breakdown tnum">
                      <span>Text {hit.ftsScore.toFixed(2)}</span>
                      <span>
                        Semantic {hit.vectorScore !== null ? hit.vectorScore.toFixed(2) : "—"}
                      </span>
                      {hit.recencyBoost > 0 && <span>Recency +{hit.recencyBoost.toFixed(3)}</span>}
                      {hit.mmrPenalty > 0 && <span>Diversity -{hit.mmrPenalty.toFixed(3)}</span>}
                      <span>{hit.renderedChars} chars</span>
                      {hit.matchedViews.map((v) => (
                        <span key={v} className="mem-pill">
                          {v === "last_user_turn" ? "Latest turn" : "Recent turns"}
                        </span>
                      ))}
                    </div>

                    {hit.matchedTerms.length > 0 && (
                      <div className="mem-terms-row">
                        {hit.matchedTerms.slice(0, 8).map((term) => (
                          <span key={term} className="mem-term-tag">
                            {term}
                          </span>
                        ))}
                      </div>
                    )}

                    <button
                      type="button"
                      className="btn-quiet mem-disclosure"
                      aria-expanded={showPrompt}
                      onClick={() =>
                        setExpandedPromptId((cur) => (cur === hit.card.id ? null : hit.card.id))
                      }
                    >
                      <Icon name="chevron" />
                      <span>Prompt preview</span>
                    </button>
                    {showPrompt && <PromptPreview text={hit.renderedText} />}
                  </article>
                );
              })}
            </div>
          )}
        </section>
      )}
      <SleepSection
        ready={ready}
        settings={settings?.sleep}
        stats={stats}
        embedder={embedder}
        embeddingJob={embeddingJob}
        checkingCoverage={checkingCoverage}
        cardRevision={cardRevision}
        canIndex={canIndex}
        onIndex={onIndex}
      />
    </div>
  );
}
