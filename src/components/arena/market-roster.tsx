"use client";

import { formatPct, formatPrice, signOf } from "@/lib/replay/format";
import { useArena } from "./arena-context";

export function MarketRoster() {
  const { dto } = useArena();

  return (
    <details className="group rounded-xl border border-line bg-ink-850/60">
      <summary className="flex cursor-pointer list-none items-center justify-between px-4 py-3">
        <h2 className="display text-sm tracking-wider text-text-mid">Frozen market roster</h2>
        <span className="text-xs text-text-lo">
          {dto.markets.length} markets
          <span className="ml-2 inline-block transition-transform group-open:rotate-90" aria-hidden>›</span>
        </span>
      </summary>
      <ul className="grid grid-cols-2 gap-px border-t border-line bg-line sm:grid-cols-3 lg:grid-cols-4">
        {dto.markets.map((m) => {
          const dir = signOf(m.change24h);
          return (
            <li key={m.market} className="flex items-center justify-between bg-ink-850 px-3 py-2">
              <span className="display text-sm text-text-hi">{m.market}</span>
              <span className="text-right">
                <span className="tnum block text-xs text-text-mid">{formatPrice(m.mark)}</span>
                <span className="tnum block text-[10px]" style={{ color: dir >= 0 ? "var(--color-fb)" : "var(--color-ko)" }}>
                  {formatPct(m.change24h)}
                </span>
              </span>
            </li>
          );
        })}
      </ul>
    </details>
  );
}
