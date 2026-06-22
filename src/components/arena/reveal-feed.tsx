"use client";

import { frameClock } from "@/lib/replay/format";
import type { ReplayEvent } from "@/lib/replay/types";
import { useArena } from "./arena-context";
import { cornerTokens } from "./corners";
import { eventVisual } from "./event-registry";

export function RevealFeed() {
  const { dto, visibleEvents, sequence, seek, fighterById } = useArena();

  return (
    <section aria-label="Reveal feed" className="flex min-h-0 flex-col rounded-xl border border-line bg-ink-850/60">
      <div className="flex items-baseline justify-between border-b border-line px-4 py-3">
        <h2 className="display text-sm tracking-wider text-text-mid">Reveal feed</h2>
        <span className="tnum text-xs text-text-lo">{visibleEvents.length} events</span>
      </div>

      <ol className="flex-1 overflow-y-auto p-2" aria-live="polite">
        {visibleEvents.length === 0 ? (
          <li className="px-2 py-6 text-center text-sm text-text-lo">The match hasn&apos;t started. Press play.</li>
        ) : (
          visibleEvents.map((e, i) => (
            <FeedItem key={e.id} event={e} isLatest={i === 0}
              corner={e.fighterId ? fighterById(e.fighterId)?.corner : undefined}
              clock={frameClock(e.sequence, dto.match.startsAt)}
              current={e.sequence === sequence}
              onSelect={() => seek(e.sequence)} />
          ))
        )}
      </ol>
    </section>
  );
}

function FeedItem({
  event,
  isLatest,
  corner,
  clock,
  current,
  onSelect,
}: {
  event: ReplayEvent;
  isLatest: boolean;
  corner?: "a" | "b";
  clock: string;
  current: boolean;
  onSelect: () => void;
}) {
  const v = eventVisual(event.kind);
  const isKo = event.kind === "liquidation";
  const hue = isKo ? "var(--color-ko)" : corner ? cornerTokens(corner).cssVar : "var(--color-text-lo)";

  return (
    <li>
      <button
        type="button"
        onClick={onSelect}
        className={`group mb-1 flex w-full gap-3 rounded-lg px-2 py-2 text-left transition-colors hover:bg-ink-800/60 ${
          current ? "bg-ink-800/40" : ""
        } ${isLatest && isKo ? "ko-flash" : ""}`}
      >
        <span className="mt-0.5 grid h-6 w-6 shrink-0 place-items-center rounded-md text-sm"
          style={{ background: `color-mix(in srgb, ${hue} 16%, transparent)`, color: hue }} aria-hidden>
          {v.mark}
        </span>

        <div className="min-w-0 flex-1">
          <div className="flex items-baseline justify-between gap-2">
            <span className={`text-sm ${isKo ? "font-semibold" : ""}`} style={{ color: isKo ? "var(--color-ko)" : "var(--color-text-hi)" }}>
              {event.summary}
            </span>
            <span className="tnum shrink-0 text-[10px] text-text-lo">{clock}</span>
          </div>

          {event.reasoning && (
            <p className="mt-0.5 text-[12px] leading-snug text-text-mid">{event.reasoning}</p>
          )}
          {event.trashtalk && (
            <p className="mt-1 inline-block rounded-md border-l-2 px-2 py-0.5 text-[12px] italic"
              style={{ borderColor: hue, color: "var(--color-text-mid)" }}>
              “{event.trashtalk}”
            </p>
          )}
        </div>
      </button>
    </li>
  );
}
