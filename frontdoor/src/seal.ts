// Stateless "sealed" values: authenticated encryption (AES-256-GCM) of a small
// JSON object, with an expiry and a purpose label. This is how the front door
// stays stateless: authorization codes, client ids and the authorize form's
// context are all sealed strings that only this service (anyone holding the
// secret) can open, so nothing needs to be stored between requests.
import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from "node:crypto";

export type Purpose = "client" | "code" | "authorize";

const keyFor = (secret: string): Buffer =>
  Buffer.from(hkdfSync("sha256", secret, "code-mode-frontdoor", "seal-v1", 32));

/** Seals `value` for `purpose`; it opens only for that purpose, before `ttlMs` has passed. */
export function seal(
  secret: string,
  purpose: Purpose,
  value: object,
  now: number,
  ttlMs?: number,
): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", keyFor(secret), iv);
  cipher.setAAD(Buffer.from(purpose));
  const body = JSON.stringify({ v: value, exp: ttlMs === undefined ? null : now + ttlMs });
  const data = Buffer.concat([cipher.update(body, "utf8"), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), data]).toString("base64url");
}

/** Opens a sealed string, or returns null if it is forged, expired or for another purpose. */
export function open<T>(secret: string, purpose: Purpose, sealed: string, now: number): T | null {
  try {
    const raw = Buffer.from(sealed, "base64url");
    if (raw.length < 12 + 16 + 2) return null;
    const decipher = createDecipheriv("aes-256-gcm", keyFor(secret), raw.subarray(0, 12));
    decipher.setAAD(Buffer.from(purpose));
    decipher.setAuthTag(raw.subarray(12, 28));
    const body = Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString("utf8");
    const { v, exp } = JSON.parse(body) as { v: T; exp: number | null };
    if (exp !== null && now > exp) return null;
    return v;
  } catch {
    return null;
  }
}
