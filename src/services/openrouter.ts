import { fighterDecisionSchema, type FighterDecision } from "@/domain/decision";
import type { OpenRouterMessage } from "./prompts";

const OPENROUTER_URL = "https://openrouter.ai/api/v1/chat/completions";
const DEFAULT_TIMEOUT_MS = 30_000;

export type ModelResult =
  | {
      status: "valid";
      raw: string;
      decision: FighterDecision;
      latencyMs: number;
      provider?: string;
    }
  | {
      status: "malformed" | "provider_error";
      raw?: string;
      error: string;
      latencyMs: number;
    };

export interface OpenRouterDecisionInput {
  model: string;
  messages: readonly OpenRouterMessage[];
}

export interface OpenRouterClientOptions {
  apiKey: string;
  fetch?: typeof globalThis.fetch;
  timeoutMs?: number;
  now?: () => number;
}

export class OpenRouterClient {
  private readonly fetchImpl: typeof globalThis.fetch;
  private readonly timeoutMs: number;
  private readonly now: () => number;

  constructor(private readonly options: OpenRouterClientOptions) {
    this.fetchImpl = options.fetch ?? globalThis.fetch;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.now = options.now ?? Date.now;
  }

  async decide(input: OpenRouterDecisionInput): Promise<ModelResult> {
    const startedAt = this.now();
    const controller = new AbortController();
    let timedOut = false;
    let timeout: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<never>((_resolve, reject) => {
      timeout = setTimeout(() => {
        timedOut = true;
        controller.abort();
        reject(new Error("OpenRouter deadline exceeded"));
      }, this.timeoutMs);
    });

    try {
      const response = await Promise.race([
        this.fetchImpl(OPENROUTER_URL, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${this.options.apiKey}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            model: input.model,
            messages: input.messages,
            temperature: 0.2,
            provider: { allow_fallbacks: false },
          }),
          signal: controller.signal,
        }),
        deadline,
      ]);

      if (!response.ok) {
        return this.providerError(`OpenRouter request failed with HTTP ${response.status}`, startedAt);
      }

      let envelope: unknown;
      try {
        envelope = JSON.parse(await response.text());
      } catch {
        return this.providerError("OpenRouter returned a non-JSON response", startedAt);
      }

      const content = assistantContent(envelope);
      if (content === undefined) {
        return this.providerError("OpenRouter response did not contain assistant text", startedAt);
      }

      let parsed: unknown;
      try {
        parsed = JSON.parse(content);
      } catch {
        return this.malformed(content, "Assistant output was not raw JSON", startedAt);
      }

      const decision = fighterDecisionSchema.safeParse(parsed);
      if (!decision.success) {
        return this.malformed(content, "Assistant output failed the fighter decision contract", startedAt);
      }

      const provider = responseProvider(envelope);
      return {
        status: "valid",
        raw: content,
        decision: decision.data,
        latencyMs: this.elapsed(startedAt),
        ...(provider === undefined ? {} : { provider }),
      };
    } catch (error) {
      if (timedOut) {
        return this.providerError(`OpenRouter request timed out after ${this.timeoutMs}ms`, startedAt);
      }
      return this.providerError(`OpenRouter request failed: ${errorMessage(error)}`, startedAt);
    } finally {
      if (timeout !== undefined) clearTimeout(timeout);
    }
  }

  private malformed(raw: string, error: string, startedAt: number): ModelResult {
    return { status: "malformed", raw, error, latencyMs: this.elapsed(startedAt) };
  }

  private providerError(error: string, startedAt: number): ModelResult {
    return { status: "provider_error", error, latencyMs: this.elapsed(startedAt) };
  }

  private elapsed(startedAt: number): number {
    return Math.max(0, Math.round(this.now() - startedAt));
  }
}

function assistantContent(value: unknown): string | undefined {
  if (!isRecord(value) || !Array.isArray(value.choices)) return undefined;
  const choice = value.choices[0];
  if (!isRecord(choice) || !isRecord(choice.message)) return undefined;
  return typeof choice.message.content === "string" ? choice.message.content : undefined;
}

function responseProvider(value: unknown): string | undefined {
  return isRecord(value) && typeof value.provider === "string" ? value.provider : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : "unknown provider failure";
}
