import type { ModelResult } from "@/services/openrouter";
import { buildFighterPrompt, type OpponentPreviousPublicState, type OpenRouterMessage } from "@/services/prompts";
import type { MarketSnapshot, SnapshotService } from "@/services/snapshots";
import type { MatchRepository, RunnableFighter } from "@/db/repositories";
import { logger as defaultLogger, type Logger } from "@/lib/logger";

export interface ModelInput {
  model: string;
  messages: readonly OpenRouterMessage[];
  snapshot: MarketSnapshot;
  opponentPreviousPublicState: OpponentPreviousPublicState;
  matchFighterId: string;
}

export interface ModelPort { decide(input: ModelInput): Promise<ModelResult> }
export type RunResult = { status: "idle" } | { status: "completed"; matchId: string; tickId: string; sequence: number };

export class MatchRunner {
  constructor(
    private readonly repo: MatchRepository,
    private readonly snapshots: Pick<SnapshotService, "build">,
    private readonly models: ModelPort,
    private readonly logger: Logger = defaultLogger,
  ) {}

  async runDueTick(now: Date): Promise<RunResult> {
    const tick = await this.repo.claimLatestDueTick(now);
    if (!tick) return { status: "idle" };
    let stage = "claimed";
    const started = Date.now();
    try {
      const snapshot = tick.snapshot as MarketSnapshot | null
        ?? await this.snapshots.build(tick.matchId, tick.scheduledAt);
      if (!tick.snapshot) await this.repo.saveSnapshot(tick.id, snapshot);
      stage = "snapshot_ready";
      this.log(tick, stage, started);

      await this.repo.applyFundingAndLiquidations(tick.id, snapshot);
      stage = "accounts_ready";
      const pending = await this.repo.getMissingDecisions(tick.id);
      await Promise.all(pending.map(async (fighter) => {
        const result = await this.decide(fighter, snapshot);
        await this.repo.saveDecision({
          tickId: tick.id,
          matchFighterId: fighter.id,
          state: result.status,
          rawOutput: result.raw ?? null,
          parsedPayload: result.status === "valid" ? result.decision : null,
          promptPayload: fighter.promptPayload,
          publicReasoning: result.status === "valid" ? result.decision.reasoning : visibleHold(result),
          trashTalk: result.status === "valid" ? result.decision.trashtalk : null,
          latencyMs: result.latencyMs,
          providerMetadata: result.status === "valid" && result.provider ? { provider: result.provider } : result.status !== "valid" ? { error: result.error } : {},
        });
      }));
      stage = "decisions_ready";
      this.log(tick, stage, started);

      await this.repo.settleAndComplete(tick.id);
      stage = "completed";
      this.log(tick, stage, started);
      return { status: "completed", matchId: tick.matchId, tickId: tick.id, sequence: tick.sequence };
    } catch (error) {
      this.logger.error("tick.failure", {
        matchId: tick.matchId, tickId: tick.id, sequence: tick.sequence, stage,
        category: error instanceof Error ? error.name : "UnknownError",
        message: error instanceof Error ? error.message : "unknown failure",
      });
      throw error;
    }
  }

  private async decide(fighter: RunnableFighter, snapshot: MarketSnapshot): Promise<ModelResult> {
    return this.models.decide({
      model: fighter.model,
      messages: buildFighterPrompt({
        fighter, snapshot, portfolio: fighter.portfolio,
        opponentPreviousPublicState: fighter.opponentPreviousPublicState,
      }),
      snapshot,
      opponentPreviousPublicState: fighter.opponentPreviousPublicState,
      matchFighterId: fighter.id,
    });
  }

  private log(tick: { id: string; matchId: string; sequence: number }, stage: string, started: number) {
    this.logger.info("tick.stage", { matchId: tick.matchId, tickId: tick.id, sequence: tick.sequence, stage, latencyMs: Date.now() - started });
  }
}

function visibleHold(result: Exclude<ModelResult, { status: "valid" }>): string {
  return result.status === "provider_error" ? "Hold: model provider unavailable." : "Hold: model response was malformed.";
}
