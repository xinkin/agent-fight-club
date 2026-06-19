import { describe, expect, it } from "vitest";
import { parseEnv } from "@/lib/env";

describe("parseEnv", () => {
  it("rejects an incomplete production environment", () => {
    expect(() => parseEnv({ NODE_ENV: "production" })).toThrow(/DATABASE_URL/);
  });

  it("accepts all required credentials", () => {
    const parsed = parseEnv({
      NODE_ENV: "test",
      DATABASE_URL: "postgres://user:pass@localhost/db",
      OPENROUTER_API_KEY: "key",
      QSTASH_CURRENT_SIGNING_KEY: "current",
      QSTASH_NEXT_SIGNING_KEY: "next",
      ADMIN_SECRET: "a".repeat(32),
      NEXT_PUBLIC_APP_URL: "https://fight.example",
      FIGHTER_DEGEN_MODEL: "provider/degen-model",
      FIGHTER_BOOMER_MODEL: "provider/boomer-model",
    });
    expect(parsed.NEXT_PUBLIC_APP_URL).toBe("https://fight.example");
  });
});
