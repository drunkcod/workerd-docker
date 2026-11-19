import type { Context, MiddlewareHandler } from "hono";
import { verify } from "hono/jwt";
import type { AppEnv } from "./env";
import { type CodeReply, fail } from "./reply";

/** Longest remaining lifetime accepted for a token; keeps stray long-lived tokens out. */
const MAX_TOKEN_LIFETIME_S = 24 * 60 * 60;

const unauthorized = (c: Context, message: string) =>
  fail(c, 401, { error: message }, { "www-authenticate": 'Bearer realm="code-mode"' });

/**
 * Requires `Authorization: Bearer <jwt>`: HS256 only, signed with JWT_SECRET,
 * with an `exp` claim no more than MAX_TOKEN_LIFETIME_S away. Fails closed if
 * the secret is not configured. On success the caller's claims are available
 * as `c.get("claims")`.
 */
export const requireJwt: MiddlewareHandler<AppEnv> = async (
  c,
  next,
): Promise<CodeReply | void> => {
  const secret = c.env.JWT_SECRET;
  if (!secret) {
    console.error("JWT_SECRET is not set; refusing /code requests");
    return fail(c, 500, { error: "authentication is not configured" });
  }
  const [scheme, token] = (c.req.header("authorization") ?? "").split(" ");
  if (scheme?.toLowerCase() !== "bearer" || !token) {
    return unauthorized(c, "missing bearer token");
  }
  try {
    // Pins HS256 (rejects "none" and other algs) and checks exp/nbf/iat.
    const payload = await verify(token, secret, { alg: "HS256" });
    if (typeof payload.exp !== "number") return unauthorized(c, "token must have an exp claim");
    if (payload.exp - Date.now() / 1000 > MAX_TOKEN_LIFETIME_S) {
      return unauthorized(c, "token lifetime is too long");
    }
    c.set("claims", { sub: typeof payload.sub === "string" ? payload.sub : undefined });
  } catch {
    return unauthorized(c, "invalid or expired token");
  }
  await next();
};
