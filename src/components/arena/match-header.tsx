"use client";

import { dayLabel, formatPct, pnlPct, toNum } from "@/lib/replay/format";
import { useArena } from "./arena-context";
import { cornerTokens } from "./corners";

export function MatchHeader() {
  const { dto, sequence } = useArena();

  return (
    <header className="flex flex-wrap items-center justify-between gap-3">
      <div className="flex items-center gap-3">
        <span aria-hidden className="grid h-9 w-9 place-items-center rounded-md border border-line bg-ink-850 font-display text-lg font-bold text-text-hi">
          AFC
        </span>
        <div>
          <h1 className="display text-xl leading-none text-text-hi">Agent Fight Club</h1>
          <p className="text-[11px] text-text-lo">AI trading duel · paper money, real moves</p>
        </div>
      </div>

      <div className="flex items-center gap-2">
        <span className="rounded-full border border-line px-2.5 py-1 text-[11px] uppercase tracking-wider text-text-mid">
          {dto.match.status === "completed" ? "Final" : dayLabel(sequence, dto.match.totalTicks)}
        </span>
        <span className="rounded-full border border-line bg-ink-850 px-2.5 py-1 text-[11px] text-text-lo">
          Real Hyperliquid data · no real money
        </span>
      </div>
    </header>
  );
}

export function ResultBanner() {
  const { dto, atEnd, fighterById } = useArena();
  if (!atEnd || !dto.winnerId) return null;

  const winner = fighterById(dto.winnerId);
  const loser = dto.fighters.find((f) => f.id !== dto.winnerId);
  if (!winner || !loser) return null;

  const tok = cornerTokens(winner.corner);
  const koCount = dto.events.filter((e) => e.kind === "liquidation").length;

  return (
    <div
      role="status"
      className="flex flex-wrap items-center justify-center gap-x-3 gap-y-1 rounded-xl border px-4 py-2.5 text-center"
      style={{ borderColor: `color-mix(in srgb, ${tok.cssVar} 40%, transparent)`, background: `color-mix(in srgb, ${tok.cssVar} 8%, transparent)` }}
    >
      <span className="display text-lg" style={{ color: tok.cssVar }}>{winner.name}</span>
      <span className="text-sm text-text-mid">defeats</span>
      <span className="display text-lg text-text-mid">{loser.name}</span>
      <span className="tnum text-sm text-text-hi">
        {formatPct((toNum(winner.stats.pnl) / toNum(dto.startingCapital)) * 100)} vs{" "}
        {pnlPct(loser.stats.pnl, dto.startingCapital)}
      </span>
      {koCount > 0 && (
        <span className="rounded-full px-2 py-0.5 text-[11px]" style={{ background: "color-mix(in srgb, var(--color-ko) 16%, transparent)", color: "var(--color-ko)" }}>
          {koCount} liquidation{koCount > 1 ? "s" : ""}
        </span>
      )}
    </div>
  );
}
