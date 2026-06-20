import type { ModelResult } from "@/services/openrouter";
import { buildFighterPrompt, type OpponentPreviousPublicState, type OpenRouterMessage } from "@/services/prompts";
import type { MarketSnapshot, SnapshotService } from "@/services/snapshots";
import type { MatchRepository, RunnableFighter } from "@/db/repositories";
import { logger as defaultLogger, type Logger } from "@/lib/logger";
import { HyperliquidError } from "@/services/hyperliquid";
import { MarketSnapshotError } from "@/services/snapshots";
import { ZodError } from "zod";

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

export type TickFailureCategory = "market_data" | "database" | "validation" | "programming" | "unknown";

export class TickExecutionError extends Error {
  constructor(
    readonly category: TickFailureCategory,
    readonly retryable: boolean,
  ) {
    super("Tick execution failed");
    this.name = "TickExecutionError";
  }
}

export class MatchRunner {
  constructor(
    private readonly repo: MatchRepository,
    private readonly snapshots: Pick<SnapshotService, "build">,
    private readonly models: ModelPort,
    private readonly logger: Logger = defaultLogger,
  ) {}

  async runDueTick(now: Date): Promise<RunResult> {
    let tick;
    try {
      tick = await this.repo.claimLatestDueTick(now);
    } catch (error) {
      throw classifyTickFailure(error);
    }
    if (!tick) return { status: "idle" };
    if (!tick.claimToken) return this.lostLease(tick);
    const claimToken = tick.claimToken;
    let stage = "claimed";
    let economicStateCommitted = false;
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
      economicStateCommitted = true;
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
      const classified = classifyTickFailure(error);
      const failure = economicStateCommitted && !classified.retryable
        ? new TickExecutionError(classified.category, true)
        : classified;
      let recorded;
      try {
        recorded = await this.repo.recordTickFailure(tick.id, claimToken, {
          category: failure.category,
          occurredAt: new Date().toISOString(),
        }, failure.retryable);
      } catch (recordingError) {
        throw classifyTickFailure(recordingError);
      }
      if (recorded.status === "lost_lease") return this.lostLease(tick);
      this.logger.error("tick.failure", {
        matchId: tick.matchId, tickId: tick.id, sequence: tick.sequence, stage,
        category: failure.category,
        message: "Tick stage failed",
      });
      throw failure;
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

export function classifyTickFailure(error: unknown): TickExecutionError {
  if (error instanceof TickExecutionError) return error;
  if (error instanceof HyperliquidError) {
    return new TickExecutionError("market_data", true);
  }
  if (error instanceof MarketSnapshotError) {
    return error.retryable
      ? new TickExecutionError("market_data", true)
      : new TickExecutionError("validation", false);
  }
  if (error instanceof ZodError) return new TickExecutionError("validation", false);
  if (isTransientDatabaseFailure(error)) return new TickExecutionError("database", true);
  if (isProgrammingFailure(error)) return new TickExecutionError("programming", false);
  return new TickExecutionError("unknown", false);
}

function isTransientDatabaseFailure(error: unknown): boolean {
  if (error === null || typeof error !== "object") return false;
  const code = (error as { code?: unknown }).code;
  if (typeof code !== "string") return false;
  return code.startsWith("08")
    || code.startsWith("53")
    || [
      "40001", "40P01", "57P01", "57P02", "57P03",
      "CONNECTION_CLOSED", "CONNECTION_DESTROYED", "CONNECTION_ENDED", "CONNECT_TIMEOUT",
      "ECONNREFUSED", "ECONNRESET", "ETIMEDOUT",
    ].includes(code);
}

function isProgrammingFailure(error: unknown): boolean {
  if (error instanceof TypeError || error instanceof RangeError || error instanceof ReferenceError || error instanceof SyntaxError) {
    return true;
  }
  if (error === null || typeof error !== "object") return false;
  const code = (error as { code?: unknown }).code;
  return typeof code === "string" && (code.startsWith("ERR_ASSERTION") || code.startsWith("ERR_INVALID_ARG"));
}

function visibleHold(result: Exclude<ModelResult, { status: "valid" }>): string {
  return result.status === "provider_error" ? "Hold: model provider unavailable." : "Hold: model response was malformed.";
}
