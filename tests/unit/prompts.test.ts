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
      opponentPreviousPublicState: { name: "Boomer", equity: "990", lastRevealedAction: "held" },
    });
    const second = buildFighterPrompt({
      fighter: { name: "Boomer", personality: "Patient", strategy: "Mean reversion" },
      snapshot: snapshotB,
      portfolio: { equity: "990", freeCash: "990", positions: [] },
      opponentPreviousPublicState: { name: "Degen", equity: "1010", lastRevealedAction: "opened ETH long" },
    });

    expect(snapshotBlock(first[1].content)).toBe(snapshotBlock(second[1].content));
    expect(snapshotBlock(first[1].content)).toBe(
      '{"capturedAt":"2026-06-19T12:00:00.000Z","markets":{"BTC":{"mark":"100000","return24h":"0.01"},"ETH":{"mark":"3500","return24h":"0.04"}}}',
    );
  });

  it("allowlists previous-public opponent state for both fighters", () => {
    const fixtures = [
      {
        fighter: { name: "Degen", personality: "Cocky", strategy: "Momentum" },
        opponent: {
          id: "boomer-id",
          name: "Boomer",
          model: "vendor/boomer",
          equity: "990",
          pnl: "-10",
          positions: [{
            market: "BTC",
            side: "short",
            leverage: 2,
            entry: "101000",
            mark: "100000",
            pnl: "20",
            liquidationPrice: "PRIVATE_LIQUIDATION_SENTINEL_BOOMER",
          }],
          lastRevealedAction: "closed ETH",
          currentDecision: "CURRENT_DECISION_SENTINEL_BOOMER",
          rawOutput: "RAW_OUTPUT_SENTINEL_BOOMER",
          privatePrompt: "PRIVATE_PROMPT_SENTINEL_BOOMER",
          privateReasoning: "PRIVATE_REASONING_SENTINEL_BOOMER",
          arbitraryExtra: "ARBITRARY_SENTINEL_BOOMER",
        },
        allowed: ["boomer-id", "vendor/boomer", "closed ETH", "101000"],
        forbidden: ["CURRENT_DECISION_SENTINEL_BOOMER", "RAW_OUTPUT_SENTINEL_BOOMER", "PRIVATE_PROMPT_SENTINEL_BOOMER", "PRIVATE_REASONING_SENTINEL_BOOMER", "ARBITRARY_SENTINEL_BOOMER", "PRIVATE_LIQUIDATION_SENTINEL_BOOMER"],
      },
      {
        fighter: { name: "Boomer", personality: "Patient", strategy: "Mean reversion" },
        opponent: {
          id: "degen-id",
          name: "Degen",
          equity: "1010",
          pnl: "10",
          positions: [{ market: "ETH", side: "long", leverage: 3, entry: "3400", mark: "3500", pnl: "30" }],
          lastRevealedAction: "opened ETH long",
          currentDecision: "CURRENT_DECISION_SENTINEL_DEGEN",
          rawOutput: "RAW_OUTPUT_SENTINEL_DEGEN",
          systemPrompt: "PRIVATE_PROMPT_SENTINEL_DEGEN",
          reasoning: "PRIVATE_REASONING_SENTINEL_DEGEN",
          hidden: "ARBITRARY_SENTINEL_DEGEN",
        },
        allowed: ["degen-id", "opened ETH long", "3400"],
        forbidden: ["CURRENT_DECISION_SENTINEL_DEGEN", "RAW_OUTPUT_SENTINEL_DEGEN", "PRIVATE_PROMPT_SENTINEL_DEGEN", "PRIVATE_REASONING_SENTINEL_DEGEN", "ARBITRARY_SENTINEL_DEGEN"],
      },
    ] as const;

    for (const fixture of fixtures) {
      const messages = buildFighterPrompt({
        fighter: fixture.fighter,
        snapshot: snapshotA,
        portfolio: {
          equity: "1010",
          freeCash: "700",
          positions: [{ market: "ETH", privatePositionId: "own-position-1" }],
        },
        opponentPreviousPublicState: fixture.opponent,
      });

      expect(messages).toHaveLength(2);
      expect(messages[0].role).toBe("system");
      expect(messages[1].role).toBe("user");
      expect(messages[1].content).toContain("own-position-1");
      for (const allowed of fixture.allowed) expect(messages[1].content).toContain(allowed);
      for (const forbidden of fixture.forbidden) expect(messages[1].content).not.toContain(forbidden);
    }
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
