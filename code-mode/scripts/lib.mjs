// Shared helpers for the scripts in this directory.
import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";

const here = (p) => new URL(`../${p}`, import.meta.url);

/** The pinned workerd release (WORKERD_VERSION), e.g. "v1.20261106.1". */
export const workerdVersion = () => readFileSync(here("WORKERD_VERSION"), "utf8").trim();

/** Registry namespace for the images. Override with IMAGE_NAMESPACE. */
export const namespace = () => process.env.IMAGE_NAMESPACE ?? "drunkcod";

/** The workerd base image to run or build on. Override whole with WORKERD_IMAGE. */
export const workerdImage = () =>
  process.env.WORKERD_IMAGE ?? `${namespace()}/workerd:${workerdVersion()}`;

const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");

/**
 * Mints an HS256 bearer token. `claims` are merged over {sub, iat, exp};
 * pass `exp: undefined` to omit it. `alg: "none"` produces an unsigned token.
 */
export function mintToken(secret, { sub = "dev", ttl = 3600, claims = {}, alg = "HS256" } = {}) {
  const now = Math.floor(Date.now() / 1000);
  const payload = { sub, iat: now, exp: now + Number(ttl), ...claims };
  const data = `${b64({ alg, typ: "JWT" })}.${b64(payload)}`;
  if (alg === "none") return `${data}.`;
  return `${data}.${createHmac("sha256", secret).update(data).digest("base64url")}`;
}
