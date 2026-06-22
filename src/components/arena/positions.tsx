"use client";

import { formatPrice, formatSignedUsd, toNum } from "@/lib/replay/format";
import type { ReplayPosition } from "@/lib/replay/types";
import { useArena } from "./arena-context";
import { cornerTokens } from "./corners";

export function Positions() {
  const { frame, fighterById } = useArena();
  const positions = frame.positions;

  return (
    <section aria-label="Open positions" className="rounded-xl border border-line bg-ink-850/60 p-4">
      <div className="mb-3 flex items-baseline justify-between">
        <h2 className="display text-sm tracking-wider text-text-mid">Open positions</h2>
        <span className="tnum text-xs text-text-lo">{positions.length} open</span>
      </div>

      {positions.length === 0 ? (
        <p className="py-6 text-center text-sm text-text-lo">No open positions at this tick — both fighters are in cash.</p>
      ) : (
        <ul className="flex flex-col gap-2">
          {positions.map((p) => (
            <PositionRow key={`${p.fighterId}:${p.market}`} position={p}
              corner={fighterById(p.fighterId)?.corner ?? "a"}
              name={fighterById(p.fighterId)?.name ?? ""} />
          ))}
        </ul>
      )}
    </section>
  );
}

function PositionRow({ position, corner, name }: { position: ReplayPosition; corner: "a" | "b"; name: string }) {
  const tok = cornerTokens(corner);
  const pnl = toNum(position.pnl);
  const up = pnl >= 0;

  return (
    <li className="flex items-center gap-3 rounded-lg border border-line-soft bg-ink-800/50 px-3 py-2">
      <span aria-hidden className="h-8 w-1 rounded-full" style={{ background: tok.cssVar }} />
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-2">
          <span className="display text-base text-text-hi">{position.market}</span>
          <span className="rounded px-1.5 py-0.5 text-[10px] uppercase tracking-wide"
            style={{ background: `color-mix(in srgb, ${tok.cssVar} 14%, transparent)`, color: tok.cssVar }}>
            {position.side} {position.leverage}x
          </span>
        </div>
        <div className="tnum text-[11px] text-text-lo">
          {name} · entry {formatPrice(position.entry)} → mark {formatPrice(position.mark)}
        </div>
      </div>
      <div className="tnum text-right text-sm" style={{ color: up ? tok.cssVar : "var(--color-ko)" }}>
        {up ? "▲" : "▼"} {formatSignedUsd(pnl)}
      </div>
    </li>
  );
}
