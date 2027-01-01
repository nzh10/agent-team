import { z } from "zod";

const rate = z.number().finite().nonnegative();
const identifier = z.string().refine((value) => value.trim().length > 0, {
  message: "must not be blank",
});
const scheduleSchema = z
  .object({
    channel: identifier.optional(),
    model: identifier.optional(),
    effective: z.iso.date(),
    input: rate,
    cacheRead: rate,
    cacheWrite: rate,
    output: rate,
  })
  .refine((row) => row.channel !== undefined || row.model !== undefined, {
    message: "must specify channel or model",
  });
const receiptSchema = z.object({
  source: z.enum(["pi", "acp", "codex", "memory"]),
  sessionId: identifier,
  id: identifier,
  asOf: z.iso.date(),
  usd: rate,
});
export const usagePricingSchema = z.object({
  schedules: z.array(scheduleSchema).default([]),
  receipts: z.array(receiptSchema).default([]),
});

export type UsagePricingConfig = z.infer<typeof usagePricingSchema>;
