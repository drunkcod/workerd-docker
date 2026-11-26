import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { after, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { fetch } from "undici";
import { createApp } from "../src/app.ts";
import type { Config } from "../src/config.ts";
import { poolSpecFromEnv, workerdEnv } from "../src/pool-config.ts";
import { type PoolOptions, type Transport, WorkerPool } from "../src/pool.ts";
import { type Backend, type Fault, type Lease, StaticBackend, Worker } from "../src/worker.ts";

const FAKE = fileURLToPath(new URL("./fake-workerd.mjs", import.meta.url));
// Abstract unix sockets exist only on Linux; elsewhere only TCP is tested.
const TRANSPORTS: Transport[] = process.platform === "linux" ? ["tcp", "unix-abstract"] : ["tcp"];
const URL_SHAPE: Record<Transport, RegExp> = {
  "tcp": /^http:\/\/127\.0\.0\.1:\d+$/,
  "unix-abstract": /^http:\/\/workerd-\d+-[0-9a-f]{8}-\d+$/,
};

const pools: WorkerPool[] = [];
after(() => Promise.all(pools.map((p) => p.stop(500))));
const logs: { event: string; [k: string]: unknown }[] = [];

function makePool(over: Partial<PoolOptions> = {}): WorkerPool {
  const pool = new WorkerPool({
    workers: 2,
    command: process.execPath,
    args: [FAKE],
    env: {},
    socket: "http",
    transport: "tcp",
    log: (event, fields) => logs.push({ event, ...fields }),
    onFatal: () => {},
    backoffMs: { min: 10, max: 50 },
    ...over,
  });
  pools.push(pool);
  return pool;
}

const get = async (lease: Lease, path: string) =>
  (await fetch(`${lease.url}${path}`, lease.dispatcher && { dispatcher: lease.dispatcher })).text();

const until = async (cond: () => boolean, ms = 5000) => {
  for (const end = Date.now() + ms; !cond(); await new Promise((r) => setTimeout(r, 10))) {
    if (Date.now() > end) throw new Error("timed out waiting");
  }
};

const worker = (backend: Backend, timeoutMs = 2000) => new Worker(backend, timeoutMs);

const listening = async (server: Server) => {
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
};
const closed = (server: Server) => new Promise<void>((r) => server.close(() => r()));
/** A loopback URL nothing listens on. */
const deadUrl = async () => {
  const server = createServer();
  const url = await listening(server);
  await closed(server);
  return url;
};

/** A backend that hands out `urls` in order and records the faults reported on them. */
function scripted(urls: string[], failover = true) {
  const faults: string[] = [];
  const backend: Backend = {
    failover,
    acquire: async () => {
      const url = urls.shift()!;
      return { url, release() {}, broken: (fault: Fault) => void faults.push(`${url} ${fault}`) };
    },
  };
  return { backend, faults, urls };
}

for (const transport of TRANSPORTS) describe(`WorkerPool over ${transport}`, () => {
  const pool = (over: Partial<PoolOptions> = {}) => makePool({ transport, ...over });

  test("starts the children, each on its own address, ready once the control fd says so", async () => {
    const p = pool({ workers: 3 });
    await p.start();
    await until(() => p.ready === 3);
    const leases = await Promise.all([p.acquire(), p.acquire(), p.acquire()]);
    assert.equal(new Set(leases.map((l) => l.url)).size, 3);
    for (const l of leases) {
      assert.match(l.url, URL_SHAPE[transport]);
      assert.equal(await get(l, "/"), "ok");
      l.release();
    }
  });

  test("passes the socket and control-fd flags after the configured arguments", async () => {
    const p = pool({ workers: 1, args: [FAKE, "serve", "--experimental", "worker.capnp"], socket: "web", cwd: "/" });
    await p.start();
    const lease = await p.acquire();
    const seen = JSON.parse(await get(lease, "/env"));
    const address = transport === "tcp" ? "127.0.0.1:0" : `unix-abstract:${new URL(lease.url).hostname}`;
    assert.deepEqual(seen.argv, ["serve", "--experimental", "worker.capnp", `--socket-addr=web=${address}`, "--control-fd=3"]);
    assert.equal(seen.cwd, "/");
    lease.release();
  });

  test("a child sees only the environment it was given", async () => {
    const p = pool({ workers: 1, env: { JWT_SECRET: "s" } });
    await p.start();
    const lease = await p.acquire();
    const { env } = JSON.parse(await get(lease, "/env")) as { env: string[] };
    // macOS adds __CF_USER_TEXT_ENCODING to every process it execs; it is not ours.
    assert.deepEqual(env.filter((k) => !k.startsWith("__CF")), ["JWT_SECRET"]);
    lease.release();
  });

  test("queues callers while every child is busy and serves them in order", async () => {
    const p = pool({ workers: 1 });
    await p.start();
    const first = await p.acquire();
    const order: string[] = [];
    const second = p.acquire().then((l) => { order.push("second"); return l; });
    const third = p.acquire().then((l) => { order.push("third"); return l; });
    await new Promise((r) => setTimeout(r, 50));
    assert.deepEqual(order, [], "nothing is free yet");
    first.release();
    (await second).release();
    (await third).release();
    assert.deepEqual(order, ["second", "third"]);
  });

  test("hands a released child to the oldest waiter, and idle children out longest-idle first", async () => {
    const p = pool({ workers: 2 });
    await p.start();
    await until(() => p.ready === 2);
    const a = await p.acquire();
    const b = await p.acquire();
    const waiting = p.acquire();
    b.release();
    assert.equal((await waiting).url, b.url, "the freed child goes straight to the waiter");
    a.release();
    const c = await p.acquire();
    assert.equal(c.url, a.url);
    c.release();
  });

  test("a child that dies while idle is skipped", async () => {
    const p = pool({ workers: 2 });
    await p.start();
    await until(() => p.ready === 2);
    const a = await p.acquire();
    const b = await p.acquire();
    a.release();
    b.release();
    a.broken("timeout"); // out of rotation while still queued as idle
    const next = await p.acquire();
    assert.equal(next.url, b.url);
    next.release();
  });

  test("a queued caller gives up when its signal aborts", async () => {
    const p = pool({ workers: 1 });
    await p.start();
    const held = await p.acquire();
    await assert.rejects(p.acquire(AbortSignal.timeout(50)), { name: "TimeoutError" });
    held.release();
    (await p.acquire()).release(); // the abandoned waiter did not eat the slot
  });

  test("restarts a child that dies, on a new address", async () => {
    const p = pool({ workers: 1 });
    await p.start();
    const lease = await p.acquire();
    await get(lease, "/die").catch(() => {});
    lease.release();
    await until(() => p.ready === 0);
    const next = await p.acquire(AbortSignal.timeout(5000));
    assert.notEqual(next.url, lease.url);
    assert.equal(await get(next, "/"), "ok");
    next.release();
    assert.ok(logs.some((l) => l.event === "workerd_exit"));
  });

  test("broken('timeout') takes the child out of rotation and replaces it", async () => {
    const p = pool({ workers: 1 });
    await p.start();
    const lease = await p.acquire();
    const pid = await get(lease, "/pid");
    lease.broken("timeout");
    lease.release();
    const next = await p.acquire(AbortSignal.timeout(5000));
    assert.notEqual(await get(next, "/pid"), pid, "a fresh process");
    next.release();
  });

  test("a lease that outlives its child cannot touch the replacement", async () => {
    const p = pool({ workers: 1 });
    await p.start();
    const old = await p.acquire();
    old.broken("timeout");
    const next = await p.acquire(AbortSignal.timeout(5000));
    old.release();
    old.release();
    old.broken("timeout");
    // `next` still holds the only slot, on a child still running: a third caller must wait.
    await assert.rejects(p.acquire(AbortSignal.timeout(50)), { name: "TimeoutError" });
    assert.equal(await get(next, "/"), "ok");
    next.release();
  });

  test("a call that lands on a child that just died is refused, and retried on a live one", async () => {
    const p = pool();
    await p.start();
    await until(() => p.ready === 2);
    const stale = await p.acquire();
    await get(stale, "/die").catch(() => {});
    await until(() => p.ready === 1);
    const faults: Fault[] = [];
    let first = true;
    const backend: Backend = {
      failover: true,
      acquire: async (signal) => {
        if (!first) return p.acquire(signal);
        first = false;
        return { ...stale, broken: (fault) => { faults.push(fault); stale.broken(fault); } };
      },
    };
    assert.deepEqual(await worker(backend).types("t"), { status: 200, body: "ok" });
    assert.deepEqual(faults, ["refused"]);
  });

  test("gives up when children keep dying before they are ready", async () => {
    let fatal: Error | undefined;
    const p = pool({ workers: 1, env: { FAKE_MODE: "crash" }, maxStartupFailures: 3, onFatal: (e) => { fatal = e; } });
    await assert.rejects(p.start(), /failed to start 3 times/);
    assert.match(String(fatal), /failed to start 3 times/);
  });

  test("kills a child that never reports listening", async () => {
    const p = pool({ workers: 1, env: { FAKE_MODE: "silent" }, startupTimeoutMs: 100, maxStartupFailures: 2 });
    await assert.rejects(p.start(), /failed to start 2 times/);
  });

  test("a missing binary counts as a startup failure instead of hanging", async () => {
    const p = pool({ workers: 1, command: "/nonexistent/workerd", maxStartupFailures: 2 });
    await assert.rejects(p.start(), /failed to start 2 times/);
  });

  test("stop() ends every child and refuses new calls", async () => {
    const p = pool();
    await p.start();
    await until(() => p.ready === 2);
    const lease = await p.acquire();
    await p.stop();
    await assert.rejects(p.acquire(), /shutting down/);
    await assert.rejects(get(lease, "/"), TypeError);
  });
});

if (process.platform !== "linux") {
  test("the unix-abstract transport is refused off Linux", () => {
    assert.throws(() => makePool({ transport: "unix-abstract" }), /needs Linux/);
  });
}

describe("Worker over a backend", () => {
  test("a refused call is retried on another worker; the code runs once", async () => {
    let hits = 0;
    const live = createServer((_, res) => { hits++; res.end("ran"); });
    const dead = await deadUrl();
    const { backend, faults } = scripted([dead, await listening(live)]);
    assert.equal((await worker(backend).exec("t", "code")).body, "ran");
    assert.equal(hits, 1);
    assert.deepEqual(faults, [`${dead} refused`]);
    await closed(live);
  });

  test("a refused call is not retried by a backend without failover", async () => {
    await assert.rejects(worker(new StaticBackend(`${await deadUrl()}/`)).types("t"), TypeError);
  });

  test("a call that times out reports the worker as broken and is not retried", async () => {
    const slow = createServer(() => {});
    const url = await listening(slow);
    const { backend, faults, urls } = scripted([url, url]);
    await assert.rejects(worker(backend, 100).exec("t", "code"), { name: "TimeoutError" });
    assert.deepEqual(faults, [`${url} timeout`]);
    assert.equal(urls.length, 1, "acquired once");
    slow.closeAllConnections();
    await closed(slow);
  });

  test("works end to end through a real pool", async () => {
    const pool = makePool({ transport: TRANSPORTS.at(-1)! });
    await pool.start();
    assert.deepEqual(await worker(pool).types("t"), { status: 200, body: "ok" });
  });
});

describe("/healthz", () => {
  const config: Config = { secret: "x".repeat(32), logCodeMaxChars: 0, workerTimeoutMs: 1000, trustProxy: false, now: Date.now };
  const deps = { worker: worker(new StaticBackend("http://unused")), log: () => {} };
  test("is 503 while no worker is ready, 200 once one is", async () => {
    let ready = false;
    const app = createApp(config, { ...deps, ready: () => ready });
    assert.equal((await app.request("/healthz")).status, 503);
    ready = true;
    assert.equal((await app.request("/healthz")).status, 200);
  });
  test("is always 200 without a ready check (the two-container setup)", async () => {
    assert.equal((await createApp(config, deps).request("/healthz")).status, 200);
  });
});

describe("pool config", () => {
  test("defaults suit the combined image", () => {
    const { workers, ...spec } = poolSpecFromEnv({}, "linux");
    assert.ok(workers >= 1);
    assert.deepEqual(spec, {
        command: "/workerd",
      args: ["serve", "--experimental", "/worker/worker.capnp"],
      cwd: "/worker",
      env: {},
      socket: "http",
      transport: "unix-abstract",
    });
  });
  test("workerd gets the default variables plus WORKERD_ENV, and nothing else", () => {
    const env = { JWT_SECRET: "j", FRONTDOOR_SECRET: "f", API_KEY: "k", WORKERD_ENV: "API_KEY, JWT_SECRET" };
    assert.deepEqual(poolSpecFromEnv(env).env, { JWT_SECRET: "j", API_KEY: "k" });
    assert.throws(() => poolSpecFromEnv({ WORKERD_ENV: "A=b" }), /not a variable name/);
  });
  test("WORKERD_TRANSPORT defaults to abstract sockets on Linux and TCP elsewhere", () => {
    assert.equal(poolSpecFromEnv({}, "darwin").transport, "tcp");
    assert.equal(poolSpecFromEnv({ WORKERD_TRANSPORT: "tcp" }, "linux").transport, "tcp");
    assert.throws(() => poolSpecFromEnv({ WORKERD_TRANSPORT: "unix" }), /WORKERD_TRANSPORT/);
  });
  test("counts must be positive integers", () => {
    assert.equal(poolSpecFromEnv({ WORKERS: "4" }).workers, 4);
    assert.throws(() => poolSpecFromEnv({ WORKERS: "0" }), /WORKERS/);
  });
  test("workerdEnv hands over only listed variables that are set", () => {
    assert.deepEqual(workerdEnv({ JWT_SECRET: "j", PATH: "/bin" }, ["JWT_SECRET", "SSL_CERT_FILE"]), { JWT_SECRET: "j" });
  });
});
