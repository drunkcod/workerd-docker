#!/usr/bin/env node
// Mints an HS256 bearer token for /code.
//   JWT_SECRET=... node scripts/mint-token.mjs [subject] [ttl-seconds]
// Defaults: subject "dev", ttl 3600 (the server rejects lifetimes over 24 h).
// Prints the token to stdout.
import { mintToken } from "./lib.mjs";

const secret = process.env.JWT_SECRET;
if (!secret) {
  console.error("set JWT_SECRET");
  process.exit(1);
}
const [sub, ttl] = process.argv.slice(2);
console.log(mintToken(secret, { sub, ttl }));
