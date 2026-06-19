import { z } from "zod";

const envSchema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  DATABASE_URL: z.string().min(1),
  OPENROUTER_API_KEY: z.string().min(1),
  QSTASH_CURRENT_SIGNING_KEY: z.string().min(1),
  QSTASH_NEXT_SIGNING_KEY: z.string().min(1),
  ADMIN_SECRET: z.string().min(32),
  NEXT_PUBLIC_APP_URL: z.string().url(),
  FIGHTER_DEGEN_MODEL: z.string().min(3),
  FIGHTER_BOOMER_MODEL: z.string().min(3),
});

export function parseEnv(source: NodeJS.ProcessEnv | Record<string, string | undefined>) {
  return envSchema.parse(source);
}

export const env = process.env.VITEST ? undefined : parseEnv(process.env);
export const publicEnv = {
  appUrl: process.env.NEXT_PUBLIC_APP_URL ?? "http://localhost:3000",
};
