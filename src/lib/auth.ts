import { createHash, timingSafeEqual } from "node:crypto";

export function hasAdminBearer(request: Request, secret: string): boolean {
  const supplied = request.headers.get("authorization")?.replace(/^Bearer /, "") ?? "";
  const actual = createHash("sha256").update(supplied).digest();
  const expected = createHash("sha256").update(secret).digest();
  return timingSafeEqual(actual, expected);
}
