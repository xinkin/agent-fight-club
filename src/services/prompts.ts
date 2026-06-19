import { z } from "zod";

export interface OpenRouterMessage {
  role: "system" | "user";
  content: string;
}

export interface FighterPromptInput {
  fighter: {
    name: string;
    personality: string;
    strategy: string;
    promptVersion?: string;
  };
  snapshot: unknown;
  portfolio: unknown;
  opponentPreviousPublicState: OpponentPreviousPublicState;
}

export interface OpponentPublicPosition {
  market: string;
  side: "long" | "short";
  leverage: number;
  entry: string;
  mark: string;
  pnl: string;
}

export interface OpponentPreviousPublicState {
  id?: string;
  slug?: string;
  name?: string;
  model?: string;
  equity?: string;
  pnl?: string;
  positions?: readonly OpponentPublicPosition[];
  lastRevealedAction?: string;
  fees?: string;
  funding?: string;
  recentPublicActions?: readonly unknown[];
  latestRejection?: string | null;
  latestModelError?: string | null;
}

const publicPositionSchema = z.object({
  market: z.string().min(1),
  side: z.enum(["long", "short"]),
  leverage: z.number().positive(),
  entry: z.string(),
  mark: z.string(),
  pnl: z.string(),
}).strip();

export const opponentPreviousPublicStateSchema = z.object({
  id: z.string().optional(),
  slug: z.string().optional(),
  name: z.string().optional(),
  model: z.string().optional(),
  equity: z.string().optional(),
  pnl: z.string().optional(),
  positions: z.array(publicPositionSchema).optional(),
  lastRevealedAction: z.string().optional(),
  fees: z.string().optional(),
  funding: z.string().optional(),
  recentPublicActions: z.array(z.unknown()).optional(),
  latestRejection: z.string().nullable().optional(),
  latestModelError: z.string().nullable().optional(),
}).strip();

const RESPONSE_CONTRACT = '{"orders":[],"reasoning":"short public rationale (1-400 chars)","trashtalk":"public trash talk (1-180 chars)"}';

export function buildFighterPrompt(input: FighterPromptInput): OpenRouterMessage[] {
  const opponentPreviousPublicState = opponentPreviousPublicStateSchema.parse(
    input.opponentPreviousPublicState,
  );
  const system = [
    `You are ${input.fighter.name}, a fighter in the Agent Fight Club paper-perpetual arena.`,
    `Persona: ${input.fighter.personality}`,
    `Trading strategy: ${input.fighter.strategy}`,
    "Arena rules:",
    "- Zero to two orders, evaluated in array order; an empty orders array means hold.",
    "- An open order is exactly: {\"action\":\"open\",\"market\":\"MARKET\",\"side\":\"long|short\",\"margin_usd\":positive number,\"leverage\":integer 1-5}.",
    "- A close order is exactly: {\"action\":\"close\",\"market\":\"MARKET\"} and closes the entire position.",
    "- Use only markets present in the supplied snapshot. Maximum four open positions; one position per market.",
    "- New margin must be at least 10 USD, at most 35% of pre-order equity, and total committed margin at most 80% of pre-order equity.",
    "- This is paper trading. The arena validates every request and may reject otherwise well-formed orders.",
    "Return raw JSON only, with no markdown fence, prose, or extra properties, matching this exact top-level contract:",
    RESPONSE_CONTRACT,
    "The reasoning field is a short public rationale, not private reasoning. Do not provide hidden chain-of-thought; provide only that concise public rationale.",
  ].join("\n");

  const user = [
    "Make your simultaneous decision from the frozen information below. The opponent block is public state from the previous tick only.",
    "MARKET_SNAPSHOT_JSON",
    stableStringify(input.snapshot),
    "OWN_STATE_JSON",
    stableStringify(input.portfolio),
    "OPPONENT_PREVIOUS_PUBLIC_STATE_JSON",
    stableStringify(opponentPreviousPublicState),
  ].join("\n");

  return [
    { role: "system", content: system },
    { role: "user", content: user },
  ];
}

function stableStringify(value: unknown): string {
  return JSON.stringify(sortJson(value));
}

function sortJson(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortJson);
  if (value !== null && typeof value === "object") {
    if (value instanceof Date) return value.toJSON();
    return Object.fromEntries(
      Object.entries(value)
        .filter(([, child]) => child !== undefined)
        .sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0)
        .map(([key, child]) => [key, sortJson(child)]),
    );
  }
  return value;
}
