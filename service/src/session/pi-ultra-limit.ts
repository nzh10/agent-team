import { futureReset } from "../quota/reset";

export const GOOGLE_AI_ULTRA = "google-ai-ultra";

// Pi 1.9.0's google-interactions transport prefixes HTTP failures with the
// status and appends these final classifications after inspecting Google's body.
export function piUltraLimit(error: string, model: string) {
  const status = Number(/^(402|403|429) /.exec(error)?.[1]);
  if (
    ((status === 402 || status === 403) &&
      error.endsWith(
        "Your Google account does not have an eligible Google AI Ultra plan. Upgrade at https://ai.dev/ultra, or use a Gemini API key.",
      )) ||
    (status === 403 &&
      error.endsWith("The Google AI Ultra plan is currently unavailable in Pi.")) ||
    (status === 429 &&
      error.endsWith(
        `${model} is not available on the Google AI Ultra plan. Choose another model.`,
      ))
  )
    return { kind: "unavailable" } as const;

  // A short Retry-After on its own is not an allowance signal. Pi appends the
  // guide only for an allowance, and prints any known reset rounded up to minutes.
  if (
    status !== 429 ||
    !error.endsWith("Learn more: https://ai.dev/connect") ||
    !/reached (?:your monthly|today's) .*?(?:allowance|limit)|Monthly Google AI Ultra allowance reached/i.test(
      error,
    )
  )
    return;
  const reset =
    /\bresets in (?:(\d+)d (\d+)h|(\d+)h (\d+)m|(\d+)m)(?:\)\. Use a Gemini API key until then\.|\.) Learn more: https:\/\/ai\.dev\/connect$/i.exec(
      error,
    );
  const minutes = reset
    ? Number(reset[1] ?? 0) * 1440 +
      Number(reset[2] ?? reset[3] ?? 0) * 60 +
      Number(reset[4] ?? reset[5] ?? 0)
    : 0;
  const now = Date.now() / 1000;
  return {
    kind: "allowance",
    resetsAt: minutes >= 5 ? futureReset(now + minutes * 60) : undefined,
  } as const;
}
