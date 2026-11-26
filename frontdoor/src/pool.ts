// A pool of workerd child processes, supervised from inside the front door's own process so a
// call to a worker is one local hop and nothing else.
//
// Each child runs with `--socket-addr <socket>=<address> --control-fd=3` and says it listens with one
// JSON line on fd 3 (`{"event":"listen","socket":"http","port":N}`). That line is the readiness
// signal, so there is nothing to probe and nothing to allocate up front.
import { type ChildProcess, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { connect } from "node:net";
import { createInterface } from "node:readline";
import type { Readable } from "node:stream";
import { Agent, type Dispatcher } from "undici";
import type { Logger } from "./log.ts";
import type { Backend, Fault, Lease } from "./worker.ts";

/** Where a new child listens, and its base URL given the port its listen event reports. */
interface Endpoint {
  /** The `--socket-addr` value. */
  readonly address: string;
  /** Undefined when the reported port is not one the child can be reached on. */
  url(port: number): string | undefined;
}

/** How the pool reaches its children. */
interface Link {
  /** A fresh endpoint for the next child. */
  endpoint(): Endpoint;
  /** What carries calls, when a URL alone cannot reach the child. */
  readonly dispatcher?: Dispatcher;
}

const links = {
  /** Loopback TCP: the OS picks a free port and the listen event names it. Works everywhere. */
  tcp: (): Link => ({
    endpoint: () => ({ address: "127.0.0.1:0", url: (port) => (port > 0 ? `http://127.0.0.1:${port}` : undefined) }),
  }),
  /**
   * Abstract unix sockets (Linux): no ports taken, nothing on the filesystem, no TCP stack. The
   * namespace is shared by the whole network namespace, so names carry this pool's pid and a random
   * tag, and every start gets a new one. workerd reports port 0; the URL's hostname is the name.
   */
  "unix-abstract": (): Link => {
    if (process.platform !== "linux") throw new Error("the unix-abstract transport needs Linux");
    const prefix = `workerd-${process.pid}-${randomBytes(4).toString("hex")}`;
    let started = 0;
    return {
      endpoint: () => {
        const name = `${prefix}-${started++}`;
        return { address: `unix-abstract:${name}`, url: () => `http://${name}` };
      },
      dispatcher: new Agent({
        connect: ({ hostname }, callback) => {
          const socket = connect({ path: `\0${hostname}` });
          const fail = (error: Error) => callback(error, null);
          socket.once("error", fail).once("connect", () => callback(null, socket.off("error", fail)));
        },
      }),
    };
  },
};

/** How the front door reaches a child: loopback TCP, or abstract unix sockets (Linux only). */
export type Transport = keyof typeof links;
export const isTransport = (name: string): name is Transport => Object.hasOwn(links, name);

/** What to run. */
export interface PoolSpec {
  /** Number of children. */
  workers: number;
  command: string;
  /** Arguments, before the `--socket-addr` and `--control-fd` flags the pool adds. */
  args: readonly string[];
  /** The child's whole environment. Nothing else is inherited. */
  env: Readonly<Record<string, string>>;
  cwd?: string;
  /** The listening socket's name in the workerd config (`sockets = [(name = "http", ...)]`). */
  socket: string;
  transport: Transport;
}

/** How patiently children are started and restarted. */
export interface PoolTuning {
  /** Kill a child that has not said it listens after this long. */
  startupTimeoutMs: number;
  /** Starts in a row that never became ready before the pool gives up. */
  maxStartupFailures: number;
  /** Restart delay: doubles per short life in a row, from min to max. */
  backoffMs: { min: number; max: number };
  /** A child that stayed up this long counts as healthy: its next restart is quick again. */
  stableMs: number;
}

const DEFAULT_TUNING: PoolTuning = {
  startupTimeoutMs: 30_000,
  maxStartupFailures: 5,
  backoffMs: { min: 250, max: 10_000 },
  stableMs: 10_000,
};

export interface PoolOptions extends PoolSpec, Partial<PoolTuning> {
  log: Logger;
  /** Called once, if the pool gives up: some child keeps dying before it is ready. */
  onFatal: (error: Error) => void;
}

/**
 * A child's time in rotation: from saying it listens until it dies or is recycled. A lease keeps the
 * rotation it was taken from, so a lease outliving its child cannot touch the next one.
 */
interface Rotation {
  readonly slot: Slot;
  readonly url: string;
}

/** How a child ended: it exited, or it could not be started at all. */
type Exit = { code: number | null; signal: NodeJS.Signals | null } | { error: string };

interface Slot {
  readonly id: number;
  child?: ChildProcess | undefined;
  /** Set while the child takes calls. */
  rotation?: Rotation | undefined;
  /** When the current child said it listens. */
  readyAt?: number | undefined;
  /** Lives in a row shorter than stableMs. */
  shortLives: number;
  /** Starts in a row that never became ready. */
  startupFailures: number;
  restartTimer?: NodeJS.Timeout;
  startupTimer?: NodeJS.Timeout;
}

const MAX_LOG_LINE = 4000;
const shuttingDown = () => new Error("worker pool is shutting down");

export class WorkerPool implements Backend {
  readonly failover = true;
  readonly #o: PoolOptions & PoolTuning;
  readonly #link: Link;
  readonly #slots: Slot[];
  /** Callers waiting for a child, oldest first. Non-empty only while `#idle` is empty. */
  readonly #waiters: PromiseWithResolvers<Lease>[] = [];
  /** Children that are healthy and not serving a call, longest idle first. */
  readonly #idle: Rotation[] = [];
  readonly #firstReady = Promise.withResolvers<void>();
  #stopping = false;
  #fatal = false;

  constructor(options: PoolOptions) {
    if (!Number.isInteger(options.workers) || options.workers < 1) throw new Error("workers must be at least 1");
    this.#o = { ...DEFAULT_TUNING, ...options };
    this.#link = links[options.transport]();
    this.#slots = Array.from({ length: options.workers }, (_, id) => ({ id, shortLives: 0, startupFailures: 0 }));
    this.#firstReady.promise.catch(() => {}); // a fatal error may settle it with nobody waiting
  }

  /** Starts every child. Resolves when the first is ready; rejects if the pool gives up first. */
  start(): Promise<void> {
    for (const slot of this.#slots) this.#spawn(slot);
    return this.#firstReady.promise;
  }

  /** Children taking calls right now. */
  get ready(): number {
    return this.#slots.filter((s) => s.rotation).length;
  }

  async acquire(signal?: AbortSignal): Promise<Lease> {
    if (this.#stopping) throw shuttingDown();
    signal?.throwIfAborted();
    const rotation = this.#nextIdle();
    if (rotation) return this.#lease(rotation);
    const waiter = Promise.withResolvers<Lease>();
    const abort = () => {
      const i = this.#waiters.indexOf(waiter);
      if (i >= 0) this.#waiters.splice(i, 1);
      waiter.reject(signal!.reason);
    };
    signal?.addEventListener("abort", abort, { once: true });
    this.#waiters.push(waiter);
    return waiter.promise.finally(() => signal?.removeEventListener("abort", abort));
  }

  /** Refuses new calls, ends every child (SIGTERM, SIGKILL after graceMs) and closes connections. */
  async stop(graceMs = 2000): Promise<void> {
    this.#stopping = true;
    for (const waiter of this.#waiters.splice(0)) waiter.reject(shuttingDown());
    await Promise.all(this.#slots.map((slot) => {
      clearTimeout(slot.restartTimer);
      clearTimeout(slot.startupTimer);
      return slot.child && terminate(slot.child, graceMs);
    }));
    await this.#link.dispatcher?.destroy();
  }

  /** Synchronous last resort for a dying process: SIGKILL every child. */
  killAll(): void {
    for (const slot of this.#slots) slot.child?.kill("SIGKILL");
  }

  // ---- distribution ----
  //
  // A child serves one call at a time, so it is either idle or busy. Idle children wait in `#idle`;
  // a caller takes the one idle longest, or waits in `#waiters` until a child becomes idle: when it
  // reports ready, or when its call is released. A call is never queued behind a busy child.

  /** The child idle longest, skipping any that left rotation while idle. */
  #nextIdle(): Rotation | undefined {
    for (let rotation; (rotation = this.#idle.shift()); ) {
      if (rotation.slot.rotation === rotation) return rotation;
    }
    return undefined;
  }

  /** A child is free: it serves the oldest waiting caller, or else joins the idle queue. */
  #offer(rotation: Rotation): void {
    if (rotation.slot.rotation !== rotation) return;
    const waiter = this.#waiters.shift();
    if (waiter) waiter.resolve(this.#lease(rotation));
    else this.#idle.push(rotation);
  }

  /** The claim on a busy child. Releasing it makes the child available again, if it is still healthy. */
  #lease(rotation: Rotation): Lease {
    const { slot, url } = rotation;
    let released = false;
    return {
      url,
      ...(this.#link.dispatcher && { dispatcher: this.#link.dispatcher }),
      release: () => {
        if (released) return;
        released = true;
        this.#offer(rotation);
      },
      broken: (fault) => {
        if (slot.rotation === rotation) this.#recycle(slot, fault);
      },
    };
  }

  // ---- children ----

  #spawn(slot: Slot): void {
    if (this.#stopping) return;
    const { command, args, cwd, env, socket, log } = this.#o;
    const endpoint = this.#link.endpoint();
    const child = spawn(command, [...args, `--socket-addr=${socket}=${endpoint.address}`, "--control-fd=3"], {
      ...(cwd !== undefined && { cwd }),
      env,
      stdio: ["ignore", "pipe", "pipe", "pipe"],
    });
    slot.child = child;
    slot.readyAt = undefined;
    log("workerd_start", { worker: slot.id, pid: child.pid });

    for (const stream of ["stdout", "stderr"] as const) {
      createInterface({ input: child[stream]! }).on("line", (line) =>
        log("workerd_log", { worker: slot.id, stream, line: line.slice(0, MAX_LOG_LINE) }));
    }
    createInterface({ input: child.stdio[3] as Readable }).on("line", (line) => {
      const url = listenUrl(line, socket, endpoint);
      if (url) this.#ready(slot, child, url);
    });
    // 'error' (it could not be started) and 'exit' can both fire; #gone acts on the first.
    child.on("exit", (code, signal) => this.#gone(slot, child, { code, signal }));
    child.on("error", (error) => this.#gone(slot, child, { error: error.message }));

    slot.startupTimer = setTimeout(() => {
      log("workerd_recycle", { worker: slot.id, reason: "startup timeout" });
      child.kill("SIGKILL");
    }, this.#o.startupTimeoutMs).unref();
  }

  #ready(slot: Slot, child: ChildProcess, url: string): void {
    if (slot.child !== child || slot.readyAt !== undefined) return;
    clearTimeout(slot.startupTimer);
    const rotation: Rotation = { slot, url };
    slot.rotation = rotation;
    slot.readyAt = Date.now();
    slot.startupFailures = 0;
    this.#o.log("workerd_ready", { worker: slot.id, pid: child.pid, url });
    this.#firstReady.resolve();
    this.#offer(rotation);
  }

  #gone(slot: Slot, child: ChildProcess, how: Exit): void {
    if (slot.child !== child) return;
    clearTimeout(slot.startupTimer);
    slot.child = undefined;
    slot.rotation = undefined;
    if (this.#stopping) return;

    const { backoffMs, stableMs, maxStartupFailures, log } = this.#o;
    const neverReady = slot.readyAt === undefined;
    const livedMs = neverReady ? 0 : Date.now() - slot.readyAt!;
    slot.shortLives = livedMs >= stableMs ? 1 : slot.shortLives + 1;
    if (neverReady) slot.startupFailures++;
    const restartInMs = Math.min(backoffMs.max, backoffMs.min * 2 ** (slot.shortLives - 1));
    log("workerd_exit", { worker: slot.id, ...how, livedMs, restartInMs });

    if (slot.startupFailures >= maxStartupFailures) {
      this.#giveUp(new Error(`worker ${slot.id} failed to start ${slot.startupFailures} times in a row (last exit: ${JSON.stringify(how)})`));
    } else {
      slot.restartTimer = setTimeout(() => this.#spawn(slot), restartInMs);
    }
  }

  /** Takes a child out of rotation at once and kills it; #gone restarts it. */
  #recycle(slot: Slot, reason: Fault): void {
    this.#o.log("workerd_recycle", { worker: slot.id, reason });
    slot.rotation = undefined;
    slot.child?.kill("SIGKILL");
  }

  #giveUp(error: Error): void {
    if (this.#fatal) return;
    this.#fatal = true;
    this.#firstReady.reject(error);
    this.#o.onFatal(error);
  }
}

/** The child's URL, if `line` is the control event saying it listens on `socket`. */
function listenUrl(line: string, socket: string, endpoint: Endpoint): string | undefined {
  try {
    const msg: { event?: unknown; socket?: unknown; port?: unknown } = JSON.parse(line);
    if (msg.event === "listen" && msg.socket === socket && Number.isInteger(msg.port)) return endpoint.url(msg.port as number);
  } catch {
    // not a control event we know
  }
  return undefined;
}

/** SIGTERM, then SIGKILL after graceMs; resolves once the child has exited. */
function terminate(child: ChildProcess, graceMs: number): Promise<void> {
  return new Promise((resolve) => {
    const kill = setTimeout(() => child.kill("SIGKILL"), graceMs).unref();
    child.once("exit", () => {
      clearTimeout(kill);
      resolve();
    });
    child.kill("SIGTERM");
  });
}
