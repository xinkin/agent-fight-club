"use client";

import { useCallback, useMemo, useRef } from "react";
import { toNum } from "@/lib/replay/format";
import type { ReplayEvent } from "@/lib/replay/types";
import { useArena } from "./arena-context";
import { cornerTokens } from "./corners";
import { eventVisual } from "./event-registry";
import { useElementWidth } from "./use-element-width";

const HEIGHT = 240;
const PAD_L = 16;
const PAD_R = 16;
const RIBBON_TOP = 18;
const RIBBON_BOTTOM = 168; // centerline region ends here
const RAIL_Y = 206;

/**
 * The Spine — the signature of the arena and its single backbone.
 *
 * It is three things at once over one shared time axis:
 *  1) the hero chart: the equity DIFFERENTIAL between fighters, filled amber
 *     when A leads and cyan when B leads, so lead changes are the area crossing
 *     the centerline;
 *  2) the event ledger: every reveal is a beat on the rail beneath the ribbon;
 *  3) the transport: drag/click/keyboard scrubs the whole arena to that moment.
 */
export function Spine() {
  const { dto, t, sequence, scrubTo, seek, fighterById } = useArena();
  const { ref, width } = useElementWidth<HTMLDivElement>();

  const lastSeq = dto.frames.length - 1;
  const innerW = Math.max(1, width - PAD_L - PAD_R);
  const yMid = (RIBBON_TOP + RIBBON_BOTTOM) / 2;
  const halfH = (RIBBON_BOTTOM - RIBBON_TOP) / 2;

  const [idA, idB] = [dto.fighters[0]?.id, dto.fighters[1]?.id];
  const cornerA = dto.fighters[0]?.corner ?? "a";
  const cornerB = dto.fighters[1]?.corner ?? "b";

  const xOf = useCallback(
    (seq: number) => PAD_L + (seq / lastSeq) * innerW,
    [innerW, lastSeq],
  );

  // Differential series + symmetric scale.
  const { amberPath, cyanPath, linePath, maxAbs } = useMemo(() => {
    const diffs = dto.frames.map((f) => toNum(f.equity[idA]) - toNum(f.equity[idB]));
    const max = Math.max(1, ...diffs.map((d) => Math.abs(d))) * 1.12;
    const yScale = halfH / max;
    const yOf = (d: number) => yMid - d * yScale;

    let line = "";
    let amber = `M ${PAD_L.toFixed(1)} ${yMid.toFixed(1)}`;
    let cyan = `M ${PAD_L.toFixed(1)} ${yMid.toFixed(1)}`;
    dto.frames.forEach((f, s) => {
      const x = xOf(s);
      const d = diffs[s];
      line += `${s === 0 ? "M" : "L"} ${x.toFixed(1)} ${yOf(d).toFixed(1)} `;
      amber += ` L ${x.toFixed(1)} ${yOf(Math.max(d, 0)).toFixed(1)}`;
      cyan += ` L ${x.toFixed(1)} ${yOf(Math.min(d, 0)).toFixed(1)}`;
    });
    const lastX = xOf(lastSeq);
    amber += ` L ${lastX.toFixed(1)} ${yMid.toFixed(1)} Z`;
    cyan += ` L ${lastX.toFixed(1)} ${yMid.toFixed(1)} Z`;
    return { amberPath: amber, cyanPath: cyan, linePath: line, maxAbs: max };
  }, [dto.frames, idA, idB, halfH, yMid, xOf, lastSeq]);

  const playheadX = PAD_L + (t / lastSeq) * innerW;

  // Map a pointer x position to a fractional sequence, then scrub.
  const surfaceRef = useRef<SVGRectElement | null>(null);
  const scrubFromClientX = useCallback(
    (clientX: number) => {
      const el = surfaceRef.current;
      if (!el) return;
      const rect = el.getBoundingClientRect();
      const frac = (clientX - rect.left - PAD_L) / innerW;
      scrubTo(Math.max(0, Math.min(lastSeq, frac * lastSeq)));
    },
    [innerW, lastSeq, scrubTo],
  );

  const onPointerDown = useCallback(
    (e: React.PointerEvent<SVGRectElement>) => {
      e.currentTarget.setPointerCapture(e.pointerId);
      scrubFromClientX(e.clientX);
    },
    [scrubFromClientX],
  );
  const onPointerMove = useCallback(
    (e: React.PointerEvent<SVGRectElement>) => {
      if (e.buttons === 1) scrubFromClientX(e.clientX);
    },
    [scrubFromClientX],
  );

  const onKeyDown = useCallback(
    (e: React.KeyboardEvent) => {
      if (e.key === "ArrowLeft") { e.preventDefault(); seek(sequence - 1); }
      else if (e.key === "ArrowRight") { e.preventDefault(); seek(sequence + 1); }
      else if (e.key === "Home") { e.preventDefault(); seek(0); }
      else if (e.key === "End") { e.preventDefault(); seek(lastSeq); }
      else if (e.key === "PageDown") { e.preventDefault(); seek(sequence - 24); }
      else if (e.key === "PageUp") { e.preventDefault(); seek(sequence + 24); }
    },
    [seek, sequence, lastSeq],
  );

  // De-clutter the rail: drop low-weight funding beats when space is tight.
  const railEvents = useMemo(() => {
    const dense = innerW < 520;
    return dto.events.filter((e) => (dense ? eventVisual(e.kind).weight >= 2 : true));
  }, [dto.events, innerW]);

  return (
    <section
      aria-label="Match timeline — the Spine"
      className="rounded-xl border border-line bg-ink-850/60 p-3"
    >
      <div className="mb-1.5 flex items-center justify-between px-1 text-[11px] uppercase tracking-wider text-text-lo">
        <span style={{ color: cornerTokens(cornerA).cssVar }}>
          ▲ {dto.fighters[0]?.name} leads
        </span>
        <span className="text-text-lo">equity differential</span>
        <span style={{ color: cornerTokens(cornerB).cssVar }}>
          {dto.fighters[1]?.name} leads ▼
        </span>
      </div>

      <div ref={ref} className="w-full">
        <svg
          width={width}
          height={HEIGHT}
          viewBox={`0 0 ${width} ${HEIGHT}`}
          role="slider"
          aria-label="Scrub match timeline"
          aria-valuemin={0}
          aria-valuemax={lastSeq}
          aria-valuenow={sequence}
          aria-valuetext={`Tick ${sequence} of ${lastSeq}`}
          tabIndex={0}
          onKeyDown={onKeyDown}
          className="block touch-none select-none outline-none"
        >
            <defs>
              <linearGradient id="amberFill" x1="0" y1="0" x2="0" y2="1">
                <stop offset="0%" stopColor="var(--color-fa)" stopOpacity="0.55" />
                <stop offset="100%" stopColor="var(--color-fa)" stopOpacity="0.06" />
              </linearGradient>
              <linearGradient id="cyanFill" x1="0" y1="1" x2="0" y2="0">
                <stop offset="0%" stopColor="var(--color-fb)" stopOpacity="0.55" />
                <stop offset="100%" stopColor="var(--color-fb)" stopOpacity="0.06" />
              </linearGradient>
            </defs>

            {/* centerline */}
            <line x1={PAD_L} y1={yMid} x2={width - PAD_R} y2={yMid} stroke="var(--color-line)" strokeWidth="1" />

            {/* differential areas */}
            <path d={amberPath} fill="url(#amberFill)" />
            <path d={cyanPath} fill="url(#cyanFill)" />
            <path d={linePath} fill="none" stroke="var(--color-text-hi)" strokeOpacity="0.5" strokeWidth="1.25" />

            {/* day gridlines (every 48 ticks) */}
            {Array.from({ length: 7 }, (_, i) => (i + 1) * 48).filter((s) => s < lastSeq).map((s) => (
              <line key={`grid-${s}`} x1={xOf(s)} y1={RIBBON_TOP} x2={xOf(s)} y2={RAIL_Y + 8}
                stroke="var(--color-line-soft)" strokeWidth="1" strokeDasharray="2 4" />
            ))}

            {/* event rail */}
            {railEvents.map((e) => (
              <SpineGlyph
                key={e.id}
                event={e}
                x={xOf(e.sequence)}
                railY={RAIL_Y}
                hue={
                  e.fighterId
                    ? cornerTokens(fighterById(e.fighterId)?.corner ?? "a").cssVar
                    : "var(--color-text-lo)"
                }
                active={e.sequence <= sequence}
                onSelect={() => seek(e.sequence)}
              />
            ))}

            {/* playhead */}
            <line x1={playheadX} y1={RIBBON_TOP - 6} x2={playheadX} y2={RAIL_Y + 12}
              stroke="var(--color-text-hi)" strokeWidth="1.5" />
            <circle cx={playheadX} cy={RIBBON_TOP - 6} r="3.5" fill="var(--color-text-hi)" />

            {/* scrub surface (on top, transparent) */}
            <rect
              ref={surfaceRef}
              x="0" y="0" width={width} height={HEIGHT}
              fill="transparent"
              className="cursor-ew-resize"
              onPointerDown={onPointerDown}
              onPointerMove={onPointerMove}
            />
        </svg>
      </div>

      <div className="mt-1 flex justify-between px-1 text-[10px] tabular-nums text-text-lo">
        {Array.from({ length: 8 }, (_, i) => i).map((d) => (
          <span key={d}>D{d + 1}</span>
        ))}
      </div>
      <span className="sr-only">
        Maximum lead in this match: ${maxAbs.toFixed(0)}. Use left and right arrow keys to step ticks, Home and End to jump.
      </span>
    </section>
  );
}

function SpineGlyph({
  event,
  x,
  railY,
  hue,
  active,
  onSelect,
}: {
  event: ReplayEvent;
  x: number;
  railY: number;
  hue: string;
  active: boolean;
  onSelect: () => void;
}) {
  const v = eventVisual(event.kind);
  const isKo = event.kind === "liquidation";
  const color = isKo ? "var(--color-ko)" : hue;
  const r = isKo ? 5.5 : 3 + v.weight * 0.4;
  const opacity = active ? 1 : 0.28;

  return (
    <g
      transform={`translate(${x} ${railY})`}
      opacity={opacity}
      className="cursor-pointer"
      onClick={onSelect}
      role="button"
      aria-label={`${v.label} at tick ${event.sequence}: ${event.summary}`}
    >
      {/* connector tick up to the centerline region */}
      <line x1="0" y1="-18" x2="0" y2="0" stroke={color} strokeOpacity={active ? 0.5 : 0.18} strokeWidth="1" />
      {isKo ? (
        <>
          <circle r={r + 3} fill="none" stroke={color} strokeWidth="1.5" className={active ? "pulse-dot" : undefined} />
          <path d="M -3 -3 L 3 3 M -3 3 L 3 -3" stroke={color} strokeWidth="1.8" />
        </>
      ) : event.kind === "lead_change" ? (
        <path d={`M 0 ${-r} L ${r} 0 L 0 ${r} L ${-r} 0 Z`} fill={color} />
      ) : event.kind === "open" ? (
        <path d={`M 0 ${-r} L ${r} ${r} L ${-r} ${r} Z`} fill={color} />
      ) : event.kind === "close" ? (
        <rect x={-r} y={-r} width={r * 2} height={r * 2} fill="none" stroke={color} strokeWidth="1.5" />
      ) : event.kind === "rejected" ? (
        <path d={`M ${-r} ${-r} L ${r} ${r} M ${-r} ${r} L ${r} ${-r}`} stroke={color} strokeWidth="1.5" />
      ) : (
        <circle r={r * 0.7} fill={color} />
      )}
      {/* generous invisible hit area */}
      <rect x="-9" y="-22" width="18" height="34" fill="transparent" />
    </g>
  );
}
