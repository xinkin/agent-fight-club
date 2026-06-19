import { describe, expect, it } from "vitest";
import { buildFighterPrompt } from "@/services/prompts";

const snapshotA = {
  markets: {
    ETH: { return24h: "0.04", mark: "3500" },
    BTC: { return24h: "0.01", mark: "100000" },
  },
  capturedAt: "2026-06-19T12:00:00.000Z",
};

const snapshotB = {
  capturedAt: "2026-06-19T12:00:00.000Z",
  markets: {
    BTC: { mark: "100000", return24h: "0.01" },
    ETH: { mark: "3500", return24h: "0.04" },
  },
};

function snapshotBlock(content: string) {
  return content.split("MARKET_SNAPSHOT_JSON\n")[1].split("\nOWN_STATE_JSON")[0];
}

describe("buildFighterPrompt", () => {
  it("serializes the same snapshot byte-identically for both fighters", () => {
    const first = buildFighterPrompt({
      fighter: { name: "Degen", personality: "Cocky", strategy: "Momentum" },
      snapshot: snapshotA,
      portfolio: { equity: "1010", freeCash: "900", positions: [] },
      opponentPreviousPublicState: { name: "Boomer", equity: "990", reasoning: "waiting" },
    });
    const second = buildFighterPrompt({
      fighter: { name: "Boomer", personality: "Patient", strategy: "Mean reversion" },
      snapshot: snapshotB,
      portfolio: { equity: "990", freeCash: "990", positions: [] },
      opponentPreviousPublicState: { name: "Degen", equity: "1010", reasoning: "riding momentum" },
    });

    expect(snapshotBlock(first[1].content)).toBe(snapshotBlock(second[1].content));
    expect(snapshotBlock(first[1].content)).toBe(
      '{"capturedAt":"2026-06-19T12:00:00.000Z","markets":{"BTC":{"mark":"100000","return24h":"0.01"},"ETH":{"mark":"3500","return24h":"0.04"}}}',
    );
  });

  it("shows own full state and only the opponent's previous public state", () => {
    const opponentCurrentDecision = "CURRENT_SECRET_SHORT_BTC";
    const messages = buildFighterPrompt({
      fighter: { name: "Degen", personality: "Cocky", strategy: "Momentum" },
      snapshot: snapshotA,
      portfolio: {
        equity: "1010",
        freeCash: "700",
        positions: [{ market: "ETH", privatePositionId: "own-position-1" }],
      },
      opponentPreviousPublicState: {
        name: "Boomer",
        equity: "990",
        reasoning: "previous-public-reasoning",
        trashtalk: "previous-public-trash",
      },
    });

    expect(messages).toHaveLength(2);
    expect(messages[0].role).toBe("system");
    expect(messages[1].role).toBe("user");
    expect(messages[1].content).toContain("own-position-1");
    expect(messages[1].content).toContain("previous-public-reasoning");
    expect(messages[1].content).not.toContain(opponentCurrentDecision);
  });

  it("defines the arena contract without requesting hidden chain-of-thought", () => {
    const [system] = buildFighterPrompt({
      fighter: { name: "Degen", personality: "Cocky", strategy: "Momentum" },
      snapshot: snapshotA,
      portfolio: {},
      opponentPreviousPublicState: {},
    });

    expect(system.content).toContain("Cocky");
    expect(system.content).toContain("Momentum");
    expect(system.content).toContain('"orders"');
    expect(system.content).toContain("Zero to two orders");
    expect(system.content).toContain("short public rationale");
    expect(system.content).toContain("Do not provide hidden chain-of-thought");
  });
});
