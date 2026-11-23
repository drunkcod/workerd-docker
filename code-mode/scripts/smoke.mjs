#!/usr/bin/env node
// Smoke test for the framework contract. Run it (after `npm run build`) before
// and after pulling upstream changes: `npm test`.
//
// By default it starts the built worker in the pinned workerd image (needs
// Docker). To test a server that is already running instead:
//   CODE_MODE_URL=http://localhost:8080 JWT_SECRET=... npm test
//
// The checks assume the sample tools. Forks that replace tools.ts should edit
// the "tools" section at the bottom; everything above it is framework.
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { mintToken, workerdImage, workerdVersion } from "./lib.mjs";

const secret = process.env.JWT_SECRET ?? "smoke-secret";
let base = process.env.CODE_MODE_URL;
const name = `code-mode-smoke-${process.pid}`;
const docker = (...a) => spawnSync("docker", a, { encoding: "utf8" });

if (!base) {
  const run = docker(
    "run", "-d", "--rm", "--init", "--name", name, "--memory=128m",
    "-e", `JWT_SECRET=${secret}`, "-v", `${process.cwd()}:/worker`, "-p", "127.0.0.1::8080",
    workerdImage(), "serve", "--experimental", "worker.capnp",
  );
  if (run.status !== 0) bail(`could not start ${workerdImage()}:\n${run.stderr}`);
  const mapping = docker("port", name, "8080/tcp").stdout.split("\n")[0].trim();
  base = `http://${mapping.replace("0.0.0.0", "127.0.0.1")}`;
}
const cleanup = () => base && !process.env.CODE_MODE_URL && docker("rm", "-f", name);
process.on("exit", cleanup);

function bail(msg) {
  console.error(msg);
  cleanup();
  process.exit(2);
}

// ---- tiny harness ---------------------------------------------------------
const token = (o) => mintToken(secret, o);
const GOOD = token({ sub: "smoke" });
const call = async (path, { method = "GET", body, auth = GOOD, headers = {} } = {}) => {
  const res = await fetch(base + path, {
    method,
    body,
    headers: { ...(auth ? { authorization: `Bearer ${auth}` } : {}), ...headers },
  });
  const text = await res.text();
  let json;
  try { json = JSON.parse(text); } catch {}
  return { status: res.status, headers: res.headers, text, json };
};
const run = (code, o = {}) => call("/code", { method: "POST", body: code, ...o });

let failed = 0;
async function check(label, fn) {
  try {
    await fn();
    console.log(`  ok    ${label}`);
  } catch (e) {
    failed++;
    console.log(`  FAIL  ${label}\n        ${e.message}`);
  }
}
function eq(actual, expected, what = "value") {
  const a = JSON.stringify(actual), b = JSON.stringify(expected);
  if (a !== b) throw new Error(`${what}: expected ${b}, got ${a}`);
}
const isError = (r, status) => {
  eq(r.status, status, "status");
  if (typeof r.json?.error !== "string") throw new Error(`not a CodeModeError: ${r.text.slice(0, 120)}`);
};

// wait for the server
for (let i = 0; ; i++) {
  try { if ((await call("/healthz", { auth: null })).status === 200) break; } catch {}
  if (i > 40) bail("server did not become healthy");
  await new Promise((r) => setTimeout(r, 250));
}

console.log(`code-mode smoke test against ${base}`);

console.log("open routes");
await check("GET /healthz is open", async () => eq((await call("/healthz", { auth: null })).text, "ok."));
await check("GET / is open", async () => eq((await call("/", { auth: null })).status, 200));

console.log("authentication");
await check("no token -> 401", async () => isError(await run("export function run(){}", { auth: null }), 401));
await check("bad signature -> 401", async () =>
  isError(await run("export function run(){}", { auth: mintToken("other-secret") }), 401));
await check("alg none -> 401", async () =>
  isError(await run("export function run(){}", { auth: token({ alg: "none" }) }), 401));
await check("missing exp -> 401", async () =>
  isError(await run("export function run(){}", { auth: token({ claims: { exp: undefined } }) }), 401));
await check("expired -> 401", async () =>
  isError(await run("export function run(){}", { auth: token({ ttl: -60 }) }), 401));
await check("lifetime over 24h -> 401", async () =>
  isError(await run("export function run(){}", { auth: token({ ttl: 90_000 }) }), 401));
await check("401 carries WWW-Authenticate", async () =>
  eq((await run("export function run(){}", { auth: null })).headers.get("www-authenticate")?.startsWith("Bearer"), true));
await check("/code/types and /code/instructions need a token", async () => {
  eq((await call("/code/types", { auth: null })).status, 401);
  eq((await call("/code/instructions", { auth: null })).status, 401);
});

console.log("routing");
await check("PUT /code -> 405 with Allow", async () => {
  const r = await call("/code", { method: "PUT", body: "x" });
  isError(r, 405);
  eq(r.headers.get("allow"), "POST", "Allow");
});
await check("unknown route -> 404 JSON", async () => isError(await call("/nope"), 404));
await check("GET /code/config publishes the limits (and needs a token)", async () => {
  const r = await call("/code/config");
  eq(r.status, 200);
  eq(Number.isInteger(r.json.maxSubmissionBytes) && r.json.maxSubmissionBytes > 0, true, "maxSubmissionBytes");
  eq(Number.isInteger(r.json.wallLimitMs) && r.json.wallLimitMs > 0, true, "wallLimitMs");
  eq((await call("/code/config", { auth: null })).status, 401);
});
await check("body at the published limit runs; one byte over -> 413", async () => {
  const { maxSubmissionBytes: max } = (await call("/code/config")).json;
  const pad = (n) => "export function run(){return 1}//" + "a".repeat(n - "export function run(){return 1}//".length);
  eq((await run(pad(max))).status, 200, "at the limit");
  isError(await run(pad(max + 1)), 413);
});

console.log("running submissions");
await check("returns a result", async () => {
  const r = await run("export function run(){ return { n: 1, s: 'x', a: [1,2] } }");
  eq(r.status, 200);
  eq(r.json, { result: { n: 1, s: "x", a: [1, 2] } });
});
await check("undefined becomes null", async () => eq((await run("export function run(){}")).json, { result: null }));
await check("awaits nested promises", async () =>
  eq((await run("export function run(){ return { a: Promise.resolve(1), b: [Promise.resolve(2)] } }")).json, { result: { a: 1, b: [2] } }));
await check("async run", async () => eq((await run("export async function run(){ return 5 }")).json, { result: 5 }));
await check("thrown error -> 400 with stack and details", async () => {
  const r = await run("export function run(){\n  throw new RangeError('boom')\n}");
  isError(r, 400);
  eq(r.json.details?.name, "RangeError", "details.name");
  eq(r.json.details?.line, 2, "details.line");
  if (!r.json.stack?.includes("submission.js")) throw new Error("stack lacks submission.js");
});
await check("syntax error -> 400 with line/column", async () => {
  const r = await run("export function run( {");
  isError(r, 400);
  eq(r.json.details?.name, "SyntaxError", "details.name");
  eq(typeof r.json.details?.line, "number", "details.line");
});
await check("missing run export -> 400", async () => isError(await run("export const x = 1"), 400));
await check("unserializable result (BigInt) -> 400", async () =>
  isError(await run("export function run(){ return 1n }"), 400));
await check("no network from the sandbox", async () => {
  const r = await run("export async function run(){ try { await fetch('http://example.com'); return 'reached' } catch (e) { return 'blocked' } }");
  eq(r.json, { result: "blocked" });
});

console.log("agent-facing documents");
await check("/code/types is one self-contained file", async () => {
  const r = await call("/code/types");
  eq(r.status, 200);
  if (/^import /m.test(r.text)) throw new Error("types contain an import");
  for (const need of ["class Tools", "CodeModeError", "type Run"])
    if (!r.text.includes(need)) throw new Error(`missing ${need}`);
});
await check("/code/instructions has the contract", async () => {
  const r = await call("/code/instructions");
  eq(r.status, 200);
  if (!r.text.includes("export function run(tools)")) throw new Error("missing run contract");
});

console.log("pinned versions");
await check("Dockerfile base matches WORKERD_VERSION", async () => {
  const m = /^ARG WORKERD_VERSION=(\S+)/m.exec(readFileSync("Dockerfile", "utf8"));
  eq(m?.[1], workerdVersion(), "Dockerfile ARG WORKERD_VERSION");
});

// ---- tools (edit for your fork) --------------------------------------------
console.log("tools (sample)");
await check("add / multiply", async () =>
  eq((await run("export async function run(t){ return [await t.add(40,2), await t.multiply(6,7)] }")).json, { result: [42, 42] }));
await check("tool argument errors -> 400", async () => {
  const r = await run("export function run(t){ return t.add('x', 1) }");
  isError(r, 400);
  eq(r.json.details?.name, "TypeError", "details.name");
});
await check("lookup hides passwordHash", async () =>
  eq((await run("export function run(t){ return t.lookup('user:1') }")).json, { result: { id: 1, name: "Ada Lovelace", role: "engineer" } }));
await check("token subject reaches the tools", async () =>
  eq((await run("export function run(t){ return t.whoami() }")).json, { result: "smoke" }));
await check("_-prefixed helpers are not callable", async () => {
  const r = await run("export async function run(t){ try { await t._publicView({id:1}); return 'called' } catch (e) { return 'blocked' } }");
  eq(r.json, { result: "blocked" });
});
await check("_-prefixed helpers are not in the types", async () => {
  if ((await call("/code/types")).text.includes("_publicView")) throw new Error("leaked into types");
});

console.log(failed ? `\n${failed} check(s) failed` : "\nall checks passed");
process.exit(failed ? 1 : 0);
