/**
 * Display formatting for decimal-string accounting values.
 *
 * Accounting values arrive as canonical decimal strings (the authoritative
 * form). These helpers parse to Number for DISPLAY ONLY — never feed the result
 * back into state as authoritative money.
 */

const usd0 = new Intl.NumberFormat("en-US", { minimumFractionDigits: 0, maximumFractionDigits: 0 });
const usd2 = new Intl.NumberFormat("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

export function toNum(value: string | number): number {
  const n = typeof value === "number" ? value : Number(value);
  return Number.isFinite(n) ? n : 0;
}

/** "$1,184.20" */
export function formatUsd(value: string | number, dp: 0 | 2 = 2): string {
  const n = toNum(value);
  return `$${(dp === 0 ? usd0 : usd2).format(n)}`;
}

/** "+$184.20" / "-$38.10" */
export function formatSignedUsd(value: string | number, dp: 0 | 2 = 2): string {
  const n = toNum(value);
  const sign = n > 0 ? "+" : n < 0 ? "-" : "";
  return `${sign}${formatUsd(Math.abs(n), dp)}`;
}

/** "+18.4%" */
export function formatPct(value: string | number, dp = 1): string {
  const n = toNum(value);
  const sign = n > 0 ? "+" : "";
  return `${sign}${n.toFixed(dp)}%`;
}

/** PnL as a percentage of starting capital. */
export function pnlPct(pnl: string | number, startingCapital: string | number): string {
  const start = toNum(startingCapital) || 1;
  return formatPct((toNum(pnl) / start) * 100);
}

/** Smart price formatting: more decimals for sub-dollar assets. */
export function formatPrice(value: string | number): string {
  const n = toNum(value);
  if (n === 0) return "0";
  const dp = n < 1 ? 5 : n < 100 ? 2 : 2;
  return new Intl.NumberFormat("en-US", { minimumFractionDigits: 0, maximumFractionDigits: dp }).format(n);
}

/** Sign as -1 | 0 | 1, for arrow/direction display without relying on color. */
export function signOf(value: string | number): -1 | 0 | 1 {
  const n = toNum(value);
  return n > 0 ? 1 : n < 0 ? -1 : 0;
}

/** "Day 4 / 7" from a tick sequence (336 ticks == 7 days == 48 ticks/day). */
export function dayLabel(sequence: number, totalTicks: number): string {
  const day = Math.min(7, Math.floor(sequence / (totalTicks / 7)) + 1);
  return `Day ${day} / 7`;
}

/** Short clock label for a frame, e.g. "D4 · 14:30". */
export function frameClock(sequence: number, startsAtIso: string): string {
  const ms = Date.parse(startsAtIso) + sequence * 30 * 60 * 1000;
  const d = new Date(ms);
  const day = Math.floor(sequence / 48) + 1;
  const hh = String(d.getUTCHours()).padStart(2, "0");
  const mm = String(d.getUTCMinutes()).padStart(2, "0");
  return `D${day} · ${hh}:${mm}`;
}
