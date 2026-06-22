"use client";

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type { ReplayDto, ReplayEvent, ReplayFighter, ReplayFrame } from "@/lib/replay/types";

/** Compress the whole match into ~28 seconds of playback. */
const PLAYBACK_SECONDS = 28;

interface ArenaClock {
  dto: ReplayDto;
  /** Continuous virtual time in [0, completedTicks]. */
  t: number;
  /** Integer current frame index (floor of t). */
  sequence: number;
  atEnd: boolean;
  playing: boolean;
  frame: ReplayFrame;
  fighters: ReplayFighter[];
  fighterById: (id: string) => ReplayFighter | undefined;
  /** Leader at the current frame (undefined on a tie). */
  leaderId?: string;
  /** Events up to and including the current sequence, newest first. */
  visibleEvents: ReplayEvent[];
  /** The single most recent event (for KO-flash detection etc.). */
  latestEvent?: ReplayEvent;
  seek: (sequence: number) => void;
  scrubTo: (t: number) => void;
  play: () => void;
  pause: () => void;
  togglePlay: () => void;
}

const ArenaContext = createContext<ArenaClock | null>(null);

export function useArena(): ArenaClock {
  const ctx = useContext(ArenaContext);
  if (!ctx) throw new Error("useArena must be used within <ArenaProvider>");
  return ctx;
}

export function ArenaProvider({
  dto,
  children,
}: {
  dto: ReplayDto;
  children: React.ReactNode;
}) {
  const lastSeq = dto.frames.length - 1;
  const [t, setT] = useState(lastSeq); // start at the final result
  const [playing, setPlaying] = useState(false);

  const rafRef = useRef<number | null>(null);
  const lastTsRef = useRef<number | null>(null);
  const ticksPerSec = lastSeq / PLAYBACK_SECONDS;

  const stop = useCallback(() => {
    if (rafRef.current !== null) cancelAnimationFrame(rafRef.current);
    rafRef.current = null;
    lastTsRef.current = null;
  }, []);

  const pause = useCallback(() => {
    setPlaying(false);
    stop();
  }, [stop]);

  const play = useCallback(() => {
    // Restart from the beginning if we're parked at the end.
    setT((prev) => (prev >= lastSeq ? 0 : prev));
    setPlaying(true);
  }, [lastSeq]);

  const togglePlay = useCallback(() => {
    setPlaying((p) => {
      if (p) {
        stop();
        return false;
      }
      setT((prev) => (prev >= lastSeq ? 0 : prev));
      return true;
    });
  }, [lastSeq, stop]);

  const seek = useCallback((sequence: number) => {
    pause();
    setT(Math.max(0, Math.min(lastSeq, Math.round(sequence))));
  }, [lastSeq, pause]);

  const scrubTo = useCallback((next: number) => {
    pause();
    setT(Math.max(0, Math.min(lastSeq, next)));
  }, [lastSeq, pause]);

  useEffect(() => {
    if (!playing) return;
    const step = (ts: number) => {
      if (lastTsRef.current === null) lastTsRef.current = ts;
      const dt = (ts - lastTsRef.current) / 1000;
      lastTsRef.current = ts;
      setT((prev) => {
        const next = prev + dt * ticksPerSec;
        if (next >= lastSeq) {
          setPlaying(false);
          return lastSeq;
        }
        return next;
      });
      rafRef.current = requestAnimationFrame(step);
    };
    rafRef.current = requestAnimationFrame(step);
    return () => {
      if (rafRef.current !== null) cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
      lastTsRef.current = null;
    };
  }, [playing, lastSeq, ticksPerSec]);

  const sequence = Math.min(lastSeq, Math.floor(t));
  const frame = dto.frames[sequence];

  const fighterById = useCallback(
    (id: string) => dto.fighters.find((f) => f.id === id),
    [dto.fighters],
  );

  const visibleEvents = useMemo(
    () =>
      dto.events
        .filter((e) => e.sequence <= sequence)
        .sort((a, b) => b.sequence - a.sequence || b.id.localeCompare(a.id)),
    [dto.events, sequence],
  );

  const value: ArenaClock = {
    dto,
    t,
    sequence,
    atEnd: t >= lastSeq,
    playing,
    frame,
    fighters: dto.fighters,
    fighterById,
    leaderId: frame.leaderId,
    visibleEvents,
    latestEvent: visibleEvents[0],
    seek,
    scrubTo,
    play,
    pause,
    togglePlay,
  };

  return <ArenaContext.Provider value={value}>{children}</ArenaContext.Provider>;
}
