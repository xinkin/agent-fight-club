/**
 * ReplayDto — the typed contract the whole arena UI renders from.
 *
 * It is a superset of the backend's current-state `ArenaDto`: it adds the
 * per-tick history (`frames`) and a flat, ordered `events` timeline needed to
 * reconstruct any moment of the match. Every view in the arena is a pure
 * projection of a single virtual clock over this object.
 *
 * For v1 this is produced by an in-repo deterministic fixture (no DB). The real
 * accelerated-match script + a `/api/matches/:id/replay` endpoint will later
 * emit the identical shape from `fighterEquityCheckpoints` + reveals, so the UI
 * never has to change.
 */

/** Each fighter owns a "corner", which maps to a hue token set (fa / fb / ...). */
export type Corner = "a" | "b";

export type Side = "long" | "short";

export type MatchStatus = "scheduled" | "active" | "completed";

/**
 * Event kinds are an open registry: the Spine glyphs and the feed renderers are
 * keyed off `kind`, so adding a new kind later (e.g. "commentary",
 * "prediction_resolved") is additive — no component rewires.
 */
export type ReplayEventKind =
  | "open"
  | "close"
  | "funding"
  | "liquidation"
  | "lead_change"
  | "rejected"
  | "hold";

export interface ReplayFighter {
  id: string;
  name: string;
  model: string;
  corner: Corner;
  /** Short persona tag, e.g. "momentum degen". */
  persona: string;
  /** Final / latest aggregate stats (decimal strings, like the backend). */
  stats: {
    equity: string;
    pnl: string;
    fees: string;
    funding: string;
    maxDrawdown: string;
    failures: number;
    rejections: number;
    liquidations: number;
  };
}

export interface ReplayPosition {
  fighterId: string;
  market: string;
  side: Side;
  leverage: number;
  marginUsd: string;
  entry: string;
  mark: string;
  /** Unrealized PnL net of funding, as of this frame. */
  pnl: string;
}

export interface ReplayEvent {
  id: string;
  sequence: number;
  /** ISO timestamp of the tick this event belongs to. */
  at: string;
  /** Absent for match-level events (e.g. some lead changes). */
  fighterId?: string;
  kind: ReplayEventKind;
  /** Pre-escaped, display-ready one-liner. */
  summary: string;
  market?: string;
  side?: Side;
  leverage?: number;
  /** Signed decimal string for funding/liquidation magnitudes. */
  amount?: string;
  reasoning?: string;
  trashtalk?: string;
}

/** One frame == one tick. `frames[i].sequence === i`. */
export interface ReplayFrame {
  sequence: number;
  at: string;
  /** fighterId -> equity (decimal string) at this tick. */
  equity: Record<string, string>;
  /** Open positions as of this tick. */
  positions: ReplayPosition[];
  /** Undefined on an exact tie. */
  leaderId?: string;
}

export interface ReplayMarketRow {
  market: string;
  mark: string;
  change24h: string;
  funding: string;
}

export interface ReplayDto {
  match: {
    id: string;
    status: MatchStatus;
    startsAt: string;
    endsAt: string;
    totalTicks: number;
    completedTicks: number;
  };
  fighters: ReplayFighter[];
  /** Length === completedTicks + 1 (sequence 0 .. completedTicks). */
  frames: ReplayFrame[];
  /** Flat, sequence-ascending list of everything that happened. */
  events: ReplayEvent[];
  markets: ReplayMarketRow[];
  startingCapital: string;
  winnerId?: string;
}
