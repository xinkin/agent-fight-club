"use client";

import { dayLabel, frameClock } from "@/lib/replay/format";
import { useArena } from "./arena-context";

export function Transport() {
  const { dto, sequence, playing, togglePlay, seek, atEnd } = useArena();
  const lastSeq = dto.frames.length - 1;

  return (
    <div className="flex items-center gap-3 rounded-xl border border-line bg-ink-850/60 px-3 py-2">
      <button
        type="button"
        onClick={togglePlay}
        aria-label={playing ? "Pause replay" : atEnd ? "Replay from start" : "Play replay"}
        className="grid h-11 w-11 shrink-0 place-items-center rounded-full bg-text-hi text-ink-950 transition-transform hover:scale-105 active:scale-95"
      >
        {playing ? (
          <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true">
            <rect x="3" y="2.5" width="3.5" height="11" rx="1" fill="currentColor" />
            <rect x="9.5" y="2.5" width="3.5" height="11" rx="1" fill="currentColor" />
          </svg>
        ) : (
          <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true">
            <path d="M4 2.5 L13 8 L4 13.5 Z" fill="currentColor" />
          </svg>
        )}
      </button>

      <button
        type="button"
        onClick={() => seek(0)}
        aria-label="Jump to start"
        className="grid h-9 w-9 shrink-0 place-items-center rounded-full border border-line text-text-mid transition-colors hover:text-text-hi"
      >
        <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true">
          <rect x="3" y="3" width="2" height="10" rx="1" fill="currentColor" />
          <path d="M13 3 L6 8 L13 13 Z" fill="currentColor" />
        </svg>
      </button>

      <div className="flex flex-1 items-baseline gap-2">
        <span className="display text-lg leading-none text-text-hi">
          {dayLabel(sequence, dto.match.totalTicks)}
        </span>
        <span className="tnum text-xs text-text-lo">{frameClock(sequence, dto.match.startsAt)}</span>
      </div>

      <span className="tnum text-xs text-text-mid">
        tick <span className="text-text-hi">{sequence}</span> / {lastSeq}
      </span>

      <span className="rounded-full border border-line px-2 py-0.5 text-[10px] uppercase tracking-wider text-text-lo">
        Replay
      </span>
    </div>
  );
}
