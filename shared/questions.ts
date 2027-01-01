export interface QuestionOption {
  label: string;
  description?: string;
}

interface QuestionSummaryOption {
  label: string;
}

export interface QuestionItem {
  id: string;
  question: string;
  options: QuestionOption[];
  multiSelect?: boolean;
  isOther?: boolean;
  isSecret?: boolean;
}

export interface QuestionSummaryItem {
  id: string;
  question: string;
  options: QuestionSummaryOption[];
  multiSelect?: boolean;
  isSecret?: boolean;
}

export interface QuestionAnswer {
  id: string;
  selected: string[];
  other?: string;
}

type QuestionOutcomeStatus = "answered" | "cancelled" | "timed_out" | "stopped";

interface ParsedQuestionResult {
  status?: QuestionOutcomeStatus;
  answers?: QuestionAnswer[];
  message?: string;
}

const QUESTION_STATUSES: ReadonlySet<string> = new Set([
  "answered",
  "cancelled",
  "timed_out",
  "stopped",
]);

function toQuestionSummaryItem(raw: unknown): QuestionSummaryItem | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const id = typeof r.id === "string" ? r.id.trim() : "";
  const question = typeof r.question === "string" ? r.question.trim() : "";
  if (!id || !question) {
    return null;
  }
  const options: QuestionSummaryOption[] = [];
  if (Array.isArray(r.options)) {
    for (const opt of r.options) {
      if (
        opt &&
        typeof opt === "object" &&
        typeof (opt as { label?: unknown }).label === "string"
      ) {
        const label = (opt as { label: string }).label.trim();
        if (label) options.push({ label });
      }
    }
  }
  return {
    id,
    question,
    options,
    ...(r.multiSelect === true && { multiSelect: true }),
    ...(r.isSecret === true && { isSecret: true }),
  };
}

function extractJsonBlock(content: string | undefined): unknown {
  if (!content) return null;
  const fenced = /(`{3,})(?:json)?\s*\n([\s\S]*?)\n\1/.exec(content);
  const candidate = fenced ? fenced[2] : content.trim();
  if (!candidate.startsWith("{")) return null;
  try {
    return JSON.parse(candidate);
  } catch {
    return null;
  }
}

export function parseAskQuestionsContent(content: string | undefined): QuestionSummaryItem[] {
  const parsed = extractJsonBlock(content);
  if (!parsed || typeof parsed !== "object") return [];
  const rawList = (parsed as { questions?: unknown }).questions;
  if (!Array.isArray(rawList)) return [];
  const items: QuestionSummaryItem[] = [];
  for (const raw of rawList) {
    const item = toQuestionSummaryItem(raw);
    if (item) items.push(item);
  }
  return items;
}

export function parseAskQuestionsResult(result: string | undefined): ParsedQuestionResult | null {
  if (!result) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(result.trim());
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object") return null;
  const r = parsed as Record<string, unknown>;
  const status =
    typeof r.status === "string" && QUESTION_STATUSES.has(r.status)
      ? (r.status as QuestionOutcomeStatus)
      : undefined;
  const message = typeof r.message === "string" ? r.message : undefined;
  let answers: QuestionAnswer[] | undefined;
  if (Array.isArray(r.answers)) {
    answers = [];
    for (const entry of r.answers) {
      if (!entry || typeof entry !== "object") continue;
      const a = entry as Record<string, unknown>;
      if (typeof a.id !== "string" || !Array.isArray(a.selected)) continue;
      const selected = a.selected.filter((v): v is string => typeof v === "string");
      answers.push({
        id: a.id,
        selected,
        ...(typeof a.other === "string" && { other: a.other }),
      });
    }
  }
  if (!status && !answers && !message) return null;
  return {
    ...(status && { status }),
    ...(answers && { answers }),
    ...(message && { message }),
  };
}

export const SECRET_ANSWER_MASK = "••••••••";

// Scrub secret answers before sending summarized question results over the wire.
// Returns undefined when a secret question has an unparseable result so raw text is omitted.
export function redactSecretQuestionResult(
  result: string,
  questions: readonly QuestionSummaryItem[],
): string | undefined {
  if (!questions.some((q) => q.isSecret)) return result;
  const knownIds = new Set(questions.map((q) => q.id.trim()).filter(Boolean));
  const secretIds = new Set(
    questions
      .filter((q) => q.isSecret)
      .map((q) => q.id.trim())
      .filter(Boolean),
  );
  const parsed = parseAskQuestionsResult(result);
  if (!parsed) return undefined;
  if (!parsed.answers) return JSON.stringify(parsed);
  const answers = parsed.answers.map((answer) => {
    const answerId = answer.id.trim();
    if (!secretIds.has(answerId) && knownIds.has(answerId)) return answer;
    const hasAnswer = answer.selected.length > 0 || answer.other !== undefined;
    return {
      id: answer.id,
      selected: [],
      ...(hasAnswer && { other: SECRET_ANSWER_MASK }),
    };
  });
  return JSON.stringify({ ...parsed, answers });
}

export function allowsOtherOption(q: Pick<QuestionItem, "options" | "isOther">): boolean {
  return !q.options.length || q.isOther !== false;
}

export function validQuestionAnswers(
  questions: QuestionItem[],
  answers: QuestionAnswer[],
): boolean {
  if (answers.length !== questions.length) return false;
  return questions.every((q, i) => {
    const a = answers[i];
    if (!a || a.id !== q.id || !Array.isArray(a.selected)) return false;
    if (
      a.other !== undefined &&
      (!allowsOtherOption(q) ||
        typeof a.other !== "string" ||
        !a.other.trim() ||
        a.other.length > 4096)
    )
      return false;
    const count = a.selected.length + Number(a.other !== undefined);
    return (
      count > 0 &&
      (q.multiSelect || count === 1) &&
      new Set(a.selected).size === a.selected.length &&
      a.selected.every((label) => q.options.some((o) => o.label === label))
    );
  });
}
