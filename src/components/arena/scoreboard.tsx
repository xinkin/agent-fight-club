"use client";

import { formatPct, formatSignedUsd, formatUsd, toNum } from "@/lib/replay/format";
import type { ReplayDto, ReplayFighter } from "@/lib/replay/types";
import { useArena } from "./arena-context";
import { cornerTokens } from "./corners";

/** Linear-interpolated equity at fractional time t, for smooth tickers. */
function equityAt(dto: ReplayDto, t: number, fighterId: string): number {
  const lo = Math.floor(t);
  const hi = Math.min(dto.frames.length - 1, lo + 1);
  const frac = t - lo;
  const a = toNum(dto.frames[lo].equity[fighterId]);
  const b = toNum(dto.frames[hi].equity[fighterId]);
  return a + (b - a) * frac;
}

export function Scoreboard() {
  const { dto, t, leaderId, atEnd } = useArena();
  const [a, b] = dto.fighters;

  return (
    <section aria-label="Scoreboard" className="grid grid-cols-1 gap-3 sm:grid-cols-[1fr_auto_1fr] sm:items-stretch">
      <FighterCard fighter={a} equity={equityAt(dto, t, a.id)} startingCapital={dto.startingCapital}
        leading={leaderId === a.id} won={atEnd && dto.winnerId === a.id} align="left" />
      <div className="hidden select-none items-center justify-center sm:flex">
        <span className="display text-2xl text-text-lo">vs</span>
      </div>
      <FighterCard fighter={b} equity={equityAt(dto, t, b.id)} startingCapital={dto.startingCapital}
        leading={leaderId === b.id} won={atEnd && dto.winnerId === b.id} align="right" />
    </section>
  );
}

function FighterCard({
  fighter,
  equity,
  startingCapital,
  leading,
  won,
  align,
}: {
  fighter: ReplayFighter;
  equity: number;
  startingCapital: string;
  leading: boolean;
  won: boolean;
  align: "left" | "right";
}) {
  const tok = cornerTokens(fighter.corner);
  const pnl = equity - toNum(startingCapital);
  const up = pnl >= 0;
  const right = align === "right";

  return (
    <article
      className={`relative overflow-hidden rounded-xl border bg-ink-850/60 p-4 transition-colors ${
        leading ? "border-transparent" : "border-line"
      }`}
      style={leading ? { boxShadow: `inset 0 0 0 1px ${tok.cssVar}, 0 0 32px -16px ${tok.cssVar}` } : undefined}
    >
      {/* corner hue spine down the edge */}
      <span aria-hidden className={`absolute inset-y-0 ${right ? "right-0" : "left-0"} w-1`} style={{ background: tok.cssVar }} />

      <div className={`flex items-center gap-2 ${right ? "flex-row-reverse text-right" : ""}`}>
        <span className="grid h-9 w-9 place-items-center rounded-md font-display text-lg font-bold"
          style={{ background: `color-mix(in srgb, ${tok.cssVar} 18%, transparent)`, color: tok.cssVar }}>
          {fighter.name.charAt(0)}
        </span>
        <div className={right ? "text-right" : ""}>
          <h2 className="display text-xl leading-none" style={{ color: tok.cssVar }}>{fighter.name}</h2>
          <p className="tnum text-[11px] text-text-lo">{fighter.model}</p>
        </div>
        {leading && (
          <span className={`ml-auto rounded-full px-2 py-0.5 text-[10px] uppercase tracking-wider ${right ? "mr-auto ml-0" : ""}`}
            style={{ background: `color-mix(in srgb, ${tok.cssVar} 16%, transparent)`, color: tok.cssVar }}>
            {won ? "Winner" : "Leads"}
          </span>
        )}
      </div>

      <div className={`mt-4 ${right ? "text-right" : ""}`}>
        <div className="tnum display text-4xl leading-none text-text-hi">{formatUsd(equity)}</div>
        <div className={`mt-1 tnum text-sm ${right ? "" : ""}`} style={{ color: up ? tok.cssVar : "var(--color-ko)" }}>
          {up ? "▲" : "▼"} {formatSignedUsd(pnl)}{" "}
          <span className="text-text-lo">({formatPct((pnl / (toNum(startingCapital) || 1)) * 100)})</span>
        </div>
      </div>

      <p className={`mt-3 text-[11px] uppercase tracking-wide text-text-lo ${right ? "text-right" : ""}`}>{fighter.persona}</p>
    </article>
  );
}
