import type { ReplayEventKind } from "@/lib/replay/types";

/**
 * Open registry mapping an event `kind` to its presentation. Adding a new kind
 * later (e.g. "commentary", "prediction_resolved") is a single entry here — the
 * Spine rail and the reveal feed both read from this, so nothing else changes.
 */
export interface EventVisual {
  /** Typographic mark (not an emoji) used in the feed. */
  mark: string;
  label: string;
  /** Relative emphasis on the Spine rail (bigger == more dramatic). */
  weight: number;
  /** Tone hint when the event is match-level (no fighter hue applies). */
  tone: "neutral" | "ko";
}

const REGISTRY: Record<ReplayEventKind, EventVisual> = {
  open: { mark: "▲", label: "Open", weight: 2, tone: "neutral" },
  close: { mark: "■", label: "Close", weight: 2, tone: "neutral" },
  liquidation: { mark: "✕", label: "Liquidation", weight: 4, tone: "ko" },
  lead_change: { mark: "◆", label: "Lead change", weight: 3, tone: "neutral" },
  funding: { mark: "≈", label: "Funding", weight: 1, tone: "neutral" },
  rejected: { mark: "⊘", label: "Rejected", weight: 2, tone: "neutral" },
  hold: { mark: "·", label: "Hold", weight: 1, tone: "neutral" },
};

const FALLBACK: EventVisual = { mark: "•", label: "Event", weight: 1, tone: "neutral" };

export function eventVisual(kind: ReplayEventKind): EventVisual {
  return REGISTRY[kind] ?? FALLBACK;
}
