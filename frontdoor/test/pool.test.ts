import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import { after, describe, test } from "node:test";
import { fetch } from "undici";
import { createApp } from "../src/app.ts";
import type { Config } from "../src/config.ts";
import { type PoolOptions, type Transport, WorkerPool } from "../src/pool.ts";
import { supervisorFromEnv, workerdEnv } from "../src/supervisor-config.ts";
import { type Backend, type Lease, StaticBackend, Worker } from "../src/worker.ts";

const FAKE = fileURLToPath(new URL("./fake-workerd.mjs", import.meta.url));

const pools: WorkerPool[] = [];
after(async () => { await Promise.all(pools.map((p) => p.stop(500))); });

const logs: { event: string; [k: string]: unknown }[] = [];

function makePoolWith(over: Partial<PoolOptions> = {}): WorkerPool {
  const pool = new WorkerPool({
    workers: 2,
    concurrency: 1,
    command: process.execPath,
    args: [FAKE],
    env: {},
    log: (event, fields) => logs.push({ event, ...fields }),
    onFatal: () => {},
    backoffMs: { min: 10, max: 50 },
    ...over,
  });
  pools.push(pool);
  return pool;
}

const get = async (lease: Lease, path: string) => (await fetch(`${lease.url}${path}`, { dispatcher: lease.dispatcher })).text();
// Abstract unix sockets exist only on Linux; elsewhere only TCP is tested.
const TRANSPORTS: Transport[] = process.platform === "linux" ? ["tcp", "unix-abstract"] : ["tcp"];
const urlShape: Record<Transport, RegExp> = { "tcp": /^http:\/\/127\.0\.0\.1:\d+$/, "unix-abstract": /^http:\/\/workerd-\d+-[0-9a-f]{8}-\d+-\d+$/ };
const config = (over: Partial<Config> = {}): Config => ({
  workerUrl: "http://unused",
  secret: "x".repeat(32),
  logCodeMaxChars: 0,
  workerTimeoutMs: 2000,
  trustProxy: false,
  now: Date.now,
  ...over,
});
const until = async (cond: () => boolean, ms = 5000) => {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error("timed out waiting");
    await new Promise((r) => setTimeout(r, 10));
  }
};

for (const transport of TRANSPORTS) describe(`WorkerPool over ${transport}`, () => {
  const makePool = (over: Partial<PoolOptions> = {}) => makePoolWith({ transport, ...over });

  test("starts the children, each on its own address, ready once the control fd says so", async () => {
    const pool = makePool({ workers: 3 });
    await pool.start();
    await until(() => pool.ready === 3);
    const leases = await Promise.all([pool.acquire(), pool.acquire(), pool.acquire()]);
    const urls = new Set(leases.map((l) => l.url));
    assert.equal(urls.size, 3, "each child has its own port");
    for (const l of leases) assert.match(l.url, urlShape[transport]);
    for (const l of leases) assert.equal(await get(l, "/"), "ok");
    for (const l of leases) l.release();
  });

  test("passes the socket and control-fd flags after the configured arguments", async () => {
    const pool = makePool({ workers: 1, args: [FAKE, "serve", "--experimental", "worker.capnp"], socket: "web", cwd: "/" });
    await pool.start();
    const lease = await pool.acquire();
    const seen = JSON.parse(await get(lease, "/env"));
    const address = transport === "tcp" ? "127.0.0.1:0" : `unix-abstract:${new URL(lease.url).hostname}`;
    assert.deepEqual(seen.argv, ["serve", "--experimental", "worker.capnp", `--socket-addr=web=${address}`, "--control-fd=3"]);
    assert.equal(seen.cwd, "/");
    lease.release();
  });

  test("a child sees only the environment it was given", async () => {
    const pool = makePool({ workers: 1, env: { JWT_SECRET: "s" } });
    await pool.start();
    const lease = await pool.acquire();
    const { env } = JSON.parse(await get(lease, "/env")) as { env: string[] };
    // macOS adds __CF_USER_TEXT_ENCODING to every process it execs; it is not ours.
    assert.deepEqual(env.filter((k) => !k.startsWith("__CF")), ["JWT_SECRET"]);
    lease.release();
  });

  test("queues callers when every child is at its concurrency and serves them in order", async () => {
    const pool = makePool({ workers: 1, concurrency: 1 });
    await pool.start();
    const first = await pool.acquire();
    const order: string[] = [];
    const second = pool.acquire().then((l) => { order.push("second"); return l; });
    const third = pool.acquire().then((l) => { order.push("third"); return l; });
    await new Promise((r) => setTimeout(r, 50));
    assert.deepEqual(order, [], "nothing is free yet");
    first.release();
    (await second).release();
    (await third).release();
    assert.deepEqual(order, ["second", "third"]);
  });

  test("prefers the least busy child", async () => {
    const pool = makePool({ workers: 2, concurrency: 4 });
    await pool.start();
    await until(() => pool.ready === 2);
    const a = await pool.acquire();
    const b = await pool.acquire();
    assert.notEqual(a.url, b.url, "the second call goes to the idle child");
    a.release();
    const c = await pool.acquire();
    assert.equal(c.url, a.url, "and once one is free again it is the emptier one");
    b.release();
    c.release();
  });

  test("a queued caller gives up when its signal aborts", async () => {
    const pool = makePool({ workers: 1 });
    await pool.start();
    const held = await pool.acquire();
    await assert.rejects(pool.acquire(AbortSignal.timeout(50)), { name: "TimeoutError" });
    held.release();
    (await pool.acquire()).release(); // the abandoned waiter did not eat the slot
  });

  test("restarts a child that dies, on a new address", async () => {
    const pool = makePool({ workers: 1 });
    await pool.start();
    const lease = await pool.acquire();
    const before = lease.url;
    await get(lease, "/die").catch(() => {});
    lease.release();
    // Until the exit is noticed the pool still believes in the old child; callers that land on it
    // get a refused connection, which Worker retries. Here, wait for the exit to register.
    await until(() => pool.ready === 0);
    const next = await pool.acquire(AbortSignal.timeout(5000));
    assert.notEqual(next.url, before);
    assert.equal(await get(next, "/"), "ok");
    next.release();
    assert.ok(logs.some((l) => l.event === "workerd_exit"));
  });

  test("broken('timeout') takes the child out of rotation and replaces it", async () => {
    const pool = makePool({ workers: 1 });
    await pool.start();
    const lease = await pool.acquire();
    const pid = await get(lease, "/pid");
    assert.equal(lease.broken("timeout"), false, "a timeout is not retried");
    lease.release();
    const next = await pool.acquire(AbortSignal.timeout(5000));
    assert.notEqual(await get(next, "/pid"), pid, "a fresh process");
    next.release();
  });

  test("a stale lease cannot corrupt the count of the replacement child", async () => {
    const pool = makePool({ workers: 1, concurrency: 1 });
    await pool.start();
    const old = await pool.acquire();
    old.broken("timeout");
    const next = await pool.acquire(AbortSignal.timeout(5000));
    old.release(); // arrives after the restart
    old.release();
    // `next` still holds the only slot: a third caller must wait.
    await assert.rejects(pool.acquire(AbortSignal.timeout(50)), { name: "TimeoutError" });
    next.release();
  });

  test("gives up when children keep dying before they are ready", async () => {
    let fatal: Error | undefined;
    const pool = makePool({ workers: 1, env: { FAKE_MODE: "crash" }, maxStartupFailures: 3, onFatal: (e) => { fatal = e; } });
    await assert.rejects(pool.start(), /failed to start 3 times/);
    assert.match(String(fatal), /failed to start 3 times/);
  });

  test("kills a child that never reports its port", async () => {
    const pool = makePool({ workers: 1, env: { FAKE_MODE: "silent" }, startupTimeoutMs: 100, maxStartupFailures: 2 });
    await assert.rejects(pool.start(), /failed to start 2 times/);
  });

  test("a missing binary counts as a startup failure instead of hanging", async () => {
    const pool = makePool({ workers: 1, command: "/nonexistent/workerd", maxStartupFailures: 2 });
    await assert.rejects(pool.start(), /failed to start 2 times/);
  });

  test("stop() ends every child and refuses new calls", async () => {
    const pool = makePool({ workers: 2 });
    await pool.start();
    await until(() => pool.ready === 2);
    const lease = await pool.acquire();
    await pool.stop();
    await assert.rejects(pool.acquire(), /shutting down/);
    await assert.rejects(get(lease, "/"), TypeError);
  });

  test("a call that lands on a child that just died is refused, and retried on a live one", async () => {
    const pool = makePool({ workers: 2 });
    await pool.start();
    await until(() => pool.ready === 2);
    const stale = await pool.acquire();
    await get(stale, "/die").catch(() => {});
    await until(() => pool.ready === 1);
    const reports: string[] = [];
    let first = true;
    const backend: Backend = {
      acquire: async (signal) => {
        if (!first) return pool.acquire(signal);
        first = false;
        return { url: stale.url, dispatcher: stale.dispatcher, release: () => stale.release(), broken: (r) => { reports.push(r); return stale.broken(r); } };
      },
    };
    assert.deepEqual(await new Worker(config(), backend).types("t"), { status: 200, body: "ok" });
    assert.deepEqual(reports, ["refused"]);
  });
});

describe("Worker over a backend", () => {

  test("a refused connection is retried on another worker; the code runs once", async () => {
    let hits = 0;
    const live = createServer((_, res) => { hits++; res.end("ran"); });
    await new Promise<void>((r) => live.listen(0, "127.0.0.1", r));
    const dead = createServer();
    await new Promise<void>((r) => dead.listen(0, "127.0.0.1", r));
    const deadPort = (dead.address() as AddressInfo).port;
    await new Promise<void>((r) => dead.close(() => r()));

    const urls = [`http://127.0.0.1:${deadPort}`, `http://127.0.0.1:${(live.address() as AddressInfo).port}`];
    const broken: string[] = [];
    const backend: Backend = {
      acquire: async () => {
        const url = urls.shift()!;
        return { url, release() {}, broken: (reason) => { broken.push(`${url} ${reason}`); return true; } };
      },
    };
    const reply = await new Worker(config(), backend).exec("t", "code");
    assert.equal(reply.body, "ran");
    assert.equal(hits, 1);
    assert.deepEqual(broken, [`http://127.0.0.1:${deadPort} refused`]);
    await new Promise<void>((r) => live.close(() => r()));
  });

  test("a static backend does not retry", async () => {
    const dead = createServer();
    await new Promise<void>((r) => dead.listen(0, "127.0.0.1", r));
    const port = (dead.address() as AddressInfo).port;
    await new Promise<void>((r) => dead.close(() => r()));
    await assert.rejects(new Worker(config(), new StaticBackend(`http://127.0.0.1:${port}/`)).types("t"), TypeError);
  });

  test("a call that times out reports the worker as broken and is not retried", async () => {
    const slow = createServer(() => {});
    await new Promise<void>((r) => slow.listen(0, "127.0.0.1", r));
    const reports: string[] = [];
    let acquired = 0;
    const url = `http://127.0.0.1:${(slow.address() as AddressInfo).port}`;
    const backend: Backend = {
      acquire: async () => { acquired++; return { url, release() {}, broken: (r) => { reports.push(r); return false; } }; },
    };
    await assert.rejects(new Worker(config({ workerTimeoutMs: 100 }), backend).exec("t", "code"), { name: "TimeoutError" });
    assert.deepEqual(reports, ["timeout"]);
    assert.equal(acquired, 1);
    slow.closeAllConnections();
    await new Promise<void>((r) => slow.close(() => r()));
  });

  test("works end to end through a real pool", async () => {
    const pool = makePoolWith({ workers: 2, transport: TRANSPORTS.at(-1) });
    await pool.start();
    const reply = await new Worker(config(), pool).types("t");
    assert.deepEqual(reply, { status: 200, body: "ok" });
  });
});

describe("/healthz", () => {
  const cfg: Config = { workerUrl: "http://unused", secret: "x".repeat(32), logCodeMaxChars: 0, workerTimeoutMs: 1000, trustProxy: false, now: Date.now };
  test("is 503 while no worker is ready, 200 once one is", async () => {
    let ready = false;
    const app = createApp(cfg, { ready: () => ready, log: () => {} });
    assert.equal((await app.request("/healthz")).status, 503);
    ready = true;
    assert.equal((await app.request("/healthz")).status, 200);
  });
  test("is always 200 without a ready check (the two-container setup)", async () => {
    assert.equal((await createApp(cfg, { log: () => {} }).request("/healthz")).status, 200);
  });
});

describe("supervisor config", () => {
  test("defaults suit the combined image", () => {
    const c = supervisorFromEnv({}, "linux");
    assert.equal(c.transport, "unix-abstract");
    assert.equal(c.bin, "/workerd");
    assert.equal(c.configPath, "/worker/worker.capnp");
    assert.equal(c.cwd, "/worker");
    assert.equal(c.concurrency, 1);
    assert.equal(c.socket, "http");
    assert.ok(c.workers >= 1);
    assert.deepEqual(c.passEnv, ["JWT_SECRET", "SSL_CERT_FILE", "SSL_CERT_DIR"]);
  });
  test("WORKERD_ENV adds to the allowlist, and rejects things that are not names", () => {
    assert.deepEqual(supervisorFromEnv({ WORKERD_ENV: "API_KEY, JWT_SECRET" }).passEnv, ["JWT_SECRET", "SSL_CERT_FILE", "SSL_CERT_DIR", "API_KEY"]);
    assert.throws(() => supervisorFromEnv({ WORKERD_ENV: "A=b" }), /not a variable name/);
  });
  test("WORKERD_TRANSPORT: abstract sockets on Linux only, TCP when asked or elsewhere", () => {
    assert.equal(supervisorFromEnv({}, "darwin").transport, "tcp");
    assert.equal(supervisorFromEnv({ WORKERD_TRANSPORT: "tcp" }, "linux").transport, "tcp");
    assert.throws(() => supervisorFromEnv({ WORKERD_TRANSPORT: "unix-abstract" }, "darwin"), /needs Linux/);
    assert.throws(() => supervisorFromEnv({ WORKERD_TRANSPORT: "unix" }, "linux"), /WORKERD_TRANSPORT/);
  });
  test("counts must be positive integers", () => {
    assert.equal(supervisorFromEnv({ WORKERS: "4" }).workers, 4);
    assert.throws(() => supervisorFromEnv({ WORKERS: "0" }), /WORKERS/);
    assert.throws(() => supervisorFromEnv({ WORKER_CONCURRENCY: "x" }), /WORKER_CONCURRENCY/);
  });
  test("workerdEnv hands over only listed variables that are set", () => {
    const env = { JWT_SECRET: "j", FRONTDOOR_SECRET: "f", PATH: "/bin" };
    assert.deepEqual(workerdEnv(env, ["JWT_SECRET", "SSL_CERT_FILE"]), { JWT_SECRET: "j" });
  });
});
