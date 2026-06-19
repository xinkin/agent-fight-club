import { z } from "zod";

const openOrderSchema = z.object({
  action: z.literal("open"),
  market: z.string().min(1),
  side: z.enum(["long", "short"]),
  margin_usd: z.number().positive(),
  leverage: z.number().int().min(1).max(5),
}).strict();

const closeOrderSchema = z.object({
  action: z.literal("close"),
  market: z.string().min(1),
}).strict();

export const fighterDecisionSchema = z.object({
  orders: z.array(z.discriminatedUnion("action", [openOrderSchema, closeOrderSchema])).max(2),
  reasoning: z.string().min(1).max(400),
  trashtalk: z.string().min(1).max(180),
}).strict();

export type FighterDecision = z.infer<typeof fighterDecisionSchema>;
