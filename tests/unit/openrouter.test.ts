import { afterEach, describe, expect, it, vi } from "vitest";
import { OpenRouterClient } from "@/services/openrouter";

const messages = [
  { role: "system" as const, content: "system" },
  { role: "user" as const, content: "user" },
];

function response(body: unknown, init: ResponseInit = {}) {
  return new Response(typeof body === "string" ? body : JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json" },
    ...init,
  });
}

describe("OpenRouterClient", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("posts the snapshotted model and returns a validated raw decision", async () => {
    const raw = '{"orders":[],"reasoning":"wait","trashtalk":"patience"}';
    const fetch = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) => {
      void _url;
      void _init;
      return response({
        provider: "TestProvider",
        choices: [{ message: { content: raw } }],
      });
    });
    const client = new OpenRouterClient({ apiKey: "secret", fetch });

    const result = await client.decide({ model: "vendor/frozen-model", messages });

    expect(result).toMatchObject({
      status: "valid",
      raw,
      provider: "TestProvider",
      decision: { orders: [], reasoning: "wait", trashtalk: "patience" },
    });
    expect(fetch).toHaveBeenCalledOnce();
    const [url, init] = fetch.mock.calls[0];
    expect(url).toBe("https://openrouter.ai/api/v1/chat/completions");
    expect(init?.method).toBe("POST");
    expect(init?.headers).toMatchObject({
      Authorization: "Bearer secret",
      "Content-Type": "application/json",
    });
    expect(JSON.parse(String(init?.body))).toEqual({
      model: "vendor/frozen-model",
      messages,
      temperature: 0.2,
      provider: { allow_fallbacks: false },
    });
  });

  it("preserves fenced JSON and reports it as malformed without repair", async () => {
    const raw = '```json\n{"orders":[],"reasoning":"wait","trashtalk":"patience"}\n```';
    const client = new OpenRouterClient({
      apiKey: "secret",
      fetch: vi.fn(async () => response({ choices: [{ message: { content: raw } }] })),
    });

    await expect(client.decide({ model: "vendor/model", messages })).resolves.toMatchObject({
      status: "malformed",
      raw,
    });
  });

  it("returns a provider error for rate limiting without throwing", async () => {
    const client = new OpenRouterClient({
      apiKey: "secret",
      fetch: vi.fn(async () => response({ error: { message: "rate limited" } }, { status: 429 })),
    });

    await expect(client.decide({ model: "vendor/model", messages })).resolves.toMatchObject({
      status: "provider_error",
      error: expect.stringContaining("429"),
    });
  });

  it("aborts a slow provider and returns a typed timeout", async () => {
    vi.useFakeTimers();
    const fetch = vi.fn((_url: string | URL | Request, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
    }));
    const client = new OpenRouterClient({ apiKey: "secret", fetch, timeoutMs: 50 });

    const pending = client.decide({ model: "vendor/model", messages });
    await vi.advanceTimersByTimeAsync(50);

    await expect(pending).resolves.toMatchObject({
      status: "provider_error",
      error: "OpenRouter request timed out after 50ms",
      latencyMs: 50,
    });
  });

  it("returns malformed for non-JSON assistant content", async () => {
    const raw = "I think we should hold.";
    const client = new OpenRouterClient({
      apiKey: "secret",
      fetch: vi.fn(async () => response({ choices: [{ message: { content: raw } }] })),
    });

    await expect(client.decide({ model: "vendor/model", messages })).resolves.toMatchObject({
      status: "malformed",
      raw,
    });
  });

  it("returns a provider error when the provider envelope is not JSON", async () => {
    const client = new OpenRouterClient({
      apiKey: "secret",
      fetch: vi.fn(async () => new Response("upstream gateway text", { status: 200 })),
    });

    await expect(client.decide({ model: "vendor/model", messages })).resolves.toMatchObject({
      status: "provider_error",
      error: "OpenRouter returned a non-JSON response",
    });
  });
});
