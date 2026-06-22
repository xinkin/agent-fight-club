import type { Corner } from "@/lib/replay/types";

/**
 * Corner -> hue mapping. Fighter identity lives entirely in tokens, so going
 * from 2 fighters to N is purely additive: add a corner + its token set.
 */
export interface CornerTokens {
  /** CSS custom property for the fighter's primary hue. */
  cssVar: string;
  cssVarBright: string;
  cssVarDim: string;
  /** Tailwind text utility (maps to the @theme color tokens). */
  text: string;
  bgSoft: string;
  ring: string;
  border: string;
}

const TOKENS: Record<Corner, CornerTokens> = {
  a: {
    cssVar: "var(--color-fa)",
    cssVarBright: "var(--color-fa-bright)",
    cssVarDim: "var(--color-fa-dim)",
    text: "text-fa",
    bgSoft: "bg-fa/10",
    ring: "ring-fa/40",
    border: "border-fa/30",
  },
  b: {
    cssVar: "var(--color-fb)",
    cssVarBright: "var(--color-fb-bright)",
    cssVarDim: "var(--color-fb-dim)",
    text: "text-fb",
    bgSoft: "bg-fb/10",
    ring: "ring-fb/40",
    border: "border-fb/30",
  },
};

export function cornerTokens(corner: Corner): CornerTokens {
  return TOKENS[corner];
}
