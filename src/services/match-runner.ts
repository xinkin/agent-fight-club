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
export type RunResult =
  | { status: "idle" }
  | { status: "lost_lease"; matchId: string; tickId: string; sequence: number }
  | { status: "completed"; matchId: string; tickId: string; sequence: number };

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
    if (!tick.claimToken) return this.lostLease(tick);
    const claimToken = tick.claimToken;
    let stage = "claimed";
    const started = Date.now();
    try {
      const context = await this.repo.captureDecisionContext(tick.id, claimToken);
      if (context.status === "lost_lease") return this.lostLease(tick);
      stage = "decision_context_ready";

      let snapshot = tick.snapshot as MarketSnapshot | null;
      if (!snapshot) {
        stage = "market_data";
        const built = await this.snapshots.build(tick.matchId, tick.scheduledAt);
        const stored = await this.repo.saveSnapshot(tick.id, claimToken, built);
        if (stored.status === "lost_lease") return this.lostLease(tick);
        snapshot = stored.value as MarketSnapshot;
      }
      stage = "snapshot_ready";
      this.log(tick, stage, started);

      stage = "settlement";
      const accounts = await this.repo.applyFundingAndLiquidations(tick.id, claimToken, snapshot);
      if (accounts.status === "lost_lease") return this.lostLease(tick);
      stage = "accounts_ready";
      this.log(tick, stage, started);
      const missing = await this.repo.getMissingDecisions(tick.id, claimToken);
      if (missing.status === "lost_lease") return this.lostLease(tick);
      if (!await this.repo.verifyClaim(tick.id, claimToken)) return this.lostLease(tick);
      stage = "model";
      const saved = await Promise.all(missing.value.map(async (fighter) => {
        const result = await this.decide(fighter, snapshot);
        return this.repo.saveDecision(claimToken, {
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
      if (saved.some((result) => result.status === "lost_lease")) return this.lostLease(tick);
      stage = "decisions_ready";
      this.log(tick, stage, started);

      stage = "settlement";
      const settled = await this.repo.settleAndComplete(tick.id, claimToken);
      if (settled.status === "lost_lease") return this.lostLease(tick);
      stage = "completed";
      this.log(tick, stage, started);
      return { status: "completed", matchId: tick.matchId, tickId: tick.id, sequence: tick.sequence };
    } catch (error) {
      this.logger.error("tick.failure", {
        matchId: tick.matchId, tickId: tick.id, sequence: tick.sequence, stage,
        category: failureCategory(stage),
        message: "Tick stage failed",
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

  private lostLease(tick: { id: string; matchId: string; sequence: number }): RunResult {
    return { status: "lost_lease", matchId: tick.matchId, tickId: tick.id, sequence: tick.sequence };
  }
}

function failureCategory(stage: string): "market_data" | "model" | "settlement" | "orchestration" {
  if (stage === "market_data") return "market_data";
  if (stage === "model") return "model";
  if (stage === "settlement") return "settlement";
  return "orchestration";
}

function visibleHold(result: Exclude<ModelResult, { status: "valid" }>): string {
  return result.status === "provider_error" ? "Hold: model provider unavailable." : "Hold: model response was malformed.";
}
