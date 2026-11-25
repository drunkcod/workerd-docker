// A pool of workerd child processes, supervised from inside the front door's own process so a
// call to a worker is one loopback HTTP hop and nothing else.
//
// Each child is started with `--socket-addr <name>=<address> --control-fd=3`, and workerd reports
// that it listens as one JSON line on fd 3 (`{"event":"listen","socket":"http","port":N}`). That
// line is the readiness signal, so there is nothing to probe. The address is either
//   - unix-abstract:<unique name> (Linux): no port is taken from the container, nothing touches the
//     filesystem, and a call skips the TCP stack. The control line says port 0.
//   - 127.0.0.1:0: the OS picks a free port and the control line names it. Works everywhere.
import { type ChildProcess, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { connect as netConnect } from "node:net";
import { createInterface } from "node:readline";
import type { Readable } from "node:stream";
import { Agent } from "undici";
import type { Logger } from "./log.ts";
import type { Backend, Lease } from "./worker.ts";

/** How the front door reaches a child. "unix-abstract" needs Linux. */
export type Transport = "tcp" | "unix-abstract";

export interface PoolOptions {
  /** Number of child processes. */
  workers: number;
  /** Requests in flight per child. 1 matches code-mode's "concurrency of 1" rule. */
  concurrency: number;
  command: string;
  /** Arguments for the command, excluding the socket and control-fd flags the pool adds. */
  args: string[];
  /** The listening socket's name in the workerd config (`sockets = [(name = "http", ...)]`). */
  socket?: string;
  /** Default "tcp". */
  transport?: Transport;
  cwd?: string;
  /** The child's whole environment. Nothing else is inherited. */
  env: Record<string, string>;
  log: Logger;
  /** Called once if workers cannot be kept alive (they keep dying before they are ready). */
  onFatal: (error: Error) => void;
  /** Give up on a child that has not reported its port after this long. Default 30 s. */
  startupTimeoutMs?: number;
  /** Consecutive failures to become ready before onFatal. Default 5. */
  maxStartupFailures?: number;
  /** Restart delay: doubles per consecutive short life, from min to max. Default 250 ms to 10 s. */
  backoffMs?: { min: number; max: number };
  /** A child that stayed up this long is considered healthy again. Default 10 s. */
  stableMs?: number;
}

type State = "starting" | "ready" | "down";

interface Slot {
  id: number;
  state: State;
  child?: ChildProcess;
  url?: string;
  /** The abstract socket name the current child was told to listen on (unix-abstract only). */
  abstractName?: string;
  inFlight: number;
  /** Bumped on every (re)start so a lease from a previous child cannot touch the new one. */
  gen: number;
  readyAt?: number;
  /** Consecutive lives shorter than stableMs. */
  shortLives: number;
  /** Consecutive starts that never became ready. */
  startupFailures: number;
  timer?: NodeJS.Timeout;
  startupTimer?: NodeJS.Timeout;
}

interface Waiter {
  resolve: (lease: Lease) => void;
  reject: (reason: unknown) => void;
  signal?: AbortSignal;
  onAbort?: () => void;
}

const MAX_LOG_LINE = 4000;

export class WorkerPool implements Backend {
  readonly #o: PoolOptions;
  readonly #slots: Slot[];
  readonly #waiters: Waiter[] = [];
  readonly #firstReady: PromiseWithResolvers<void> = Promise.withResolvers<void>();
  #cursor = 0;
  #stopping = false;
  #fatal = false;
  readonly #transport: Transport;
  /** unix-abstract only: one keep-alive agent for every child; a lease's hostname picks the socket. */
  readonly #dispatcher?: Agent;
  /** unix-abstract only: makes socket names unique to this pool, as the namespace is shared. */
  readonly #namePrefix: string;

  constructor(options: PoolOptions) {
    if (!Number.isInteger(options.workers) || options.workers < 1) throw new Error("workers must be at least 1");
    if (!Number.isInteger(options.concurrency) || options.concurrency < 1) throw new Error("concurrency must be at least 1");
    this.#o = options;
    this.#transport = options.transport ?? "tcp";
    if (this.#transport === "unix-abstract" && process.platform !== "linux") {
      throw new Error("the unix-abstract transport needs Linux");
    }
    this.#namePrefix = `workerd-${process.pid}-${randomBytes(4).toString("hex")}`;
    if (this.#transport === "unix-abstract") {
      // Lease URLs are http://<abstract name>/...; the hostname is only a key for this connector.
      this.#dispatcher = new Agent({
        connect: ({ hostname }, callback) => {
          const socket = netConnect({ path: `\0${hostname}` });
          const onError = (error: Error) => callback(error, null);
          socket.once("error", onError);
          socket.once("connect", () => {
            socket.off("error", onError);
            callback(null, socket);
          });
        },
      });
    }
    this.#slots = Array.from({ length: options.workers }, (_, id) => ({
      id, state: "down", inFlight: 0, gen: 0, shortLives: 0, startupFailures: 0,
    }));
    // Nobody may be awaiting this when a fatal error settles it.
    this.#firstReady.promise.catch(() => {});
  }

  /** Starts every child. Resolves when the first is ready; rejects if the pool gives up first. */
  start(): Promise<void> {
    for (const slot of this.#slots) this.#spawn(slot);
    return this.#firstReady.promise;
  }

  /** How many children are ready to take requests. */
  get ready(): number {
    return this.#slots.filter((s) => s.state === "ready").length;
  }

  get size(): number {
    return this.#slots.length;
  }

  async acquire(signal?: AbortSignal): Promise<Lease> {
    if (this.#stopping) throw new Error("worker pool is shutting down");
    signal?.throwIfAborted();
    const lease = this.#take();
    if (lease) return lease;
    return new Promise<Lease>((resolve, reject) => {
      const waiter: Waiter = { resolve, reject, signal };
      if (signal) {
        waiter.onAbort = () => {
          const i = this.#waiters.indexOf(waiter);
          if (i >= 0) this.#waiters.splice(i, 1);
          reject(signal.reason);
        };
        signal.addEventListener("abort", waiter.onAbort, { once: true });
      }
      this.#waiters.push(waiter);
    });
  }

  /** Stops accepting calls, asks every child to exit (SIGTERM), and kills any that linger. */
  async stop(graceMs = 2000): Promise<void> {
    this.#stopping = true;
    for (const w of this.#waiters.splice(0)) {
      if (w.signal && w.onAbort) w.signal.removeEventListener("abort", w.onAbort);
      w.reject(new Error("worker pool is shutting down"));
    }
    try {
      await this.#stopChildren(graceMs);
    } finally {
      await this.#dispatcher?.destroy().catch(() => {});
    }
  }

  async #stopChildren(graceMs: number): Promise<void> {
    await Promise.all(this.#slots.map((slot) => {
      clearTimeout(slot.timer);
      clearTimeout(slot.startupTimer);
      const child = slot.child;
      if (!child) return;
      return new Promise<void>((resolve) => {
        const kill = setTimeout(() => child.kill("SIGKILL"), graceMs);
        kill.unref();
        child.once("exit", () => { clearTimeout(kill); resolve(); });
        child.kill("SIGTERM");
      });
    }));
  }

  /** Synchronous last resort for a dying process: SIGKILL every child. */
  killAll(): void {
    for (const slot of this.#slots) slot.child?.kill("SIGKILL");
  }

  // ---- leases ----

  #take(): Lease | undefined {
    let best: Slot | undefined;
    const n = this.#slots.length;
    // Least in flight wins; scanning from a rotating start spreads ties across children.
    for (let k = 0; k < n; k++) {
      const slot = this.#slots[(this.#cursor + k) % n]!;
      if (slot.state !== "ready" || slot.inFlight >= this.#o.concurrency) continue;
      if (!best || slot.inFlight < best.inFlight) best = slot;
    }
    if (!best) return undefined;
    this.#cursor = (best.id + 1) % n;
    return this.#lease(best);
  }

  #lease(slot: Slot): Lease {
    const gen = slot.gen;
    const url = slot.url!;
    let released = false;
    slot.inFlight++;
    return {
      url,
      dispatcher: this.#dispatcher,
      release: () => {
        if (released) return;
        released = true;
        if (slot.gen === gen) slot.inFlight--;
        this.#pump();
      },
      broken: (reason) => {
        if (slot.gen === gen && slot.state === "ready") this.#recycle(slot, reason);
        return reason === "refused";
      },
    };
  }

  /** Hands free workers to queued callers, oldest first. */
  #pump(): void {
    while (this.#waiters.length > 0) {
      const lease = this.#take();
      if (!lease) return;
      const w = this.#waiters.shift()!;
      if (w.signal && w.onAbort) w.signal.removeEventListener("abort", w.onAbort);
      w.resolve(lease);
    }
  }

  // ---- children ----

  #spawn(slot: Slot): void {
    if (this.#stopping) return;
    const o = this.#o;
    const socket = o.socket ?? "http";
    slot.gen++;
    slot.state = "starting";
    slot.url = undefined;
    slot.inFlight = 0;
    slot.readyAt = undefined;
    // A fresh name per start: a lingering predecessor can never be mistaken for this child.
    slot.abstractName = this.#transport === "unix-abstract" ? `${this.#namePrefix}-${slot.id}-${slot.gen}` : undefined;
    const address = slot.abstractName ? `unix-abstract:${slot.abstractName}` : "127.0.0.1:0";

    const child = spawn(o.command, [...o.args, `--socket-addr=${socket}=${address}`, "--control-fd=3"], {
      cwd: o.cwd,
      env: o.env,
      stdio: ["ignore", "pipe", "pipe", "pipe"],
    });
    slot.child = child;
    o.log("workerd_start", { worker: slot.id, pid: child.pid });

    for (const stream of ["stdout", "stderr"] as const) {
      const out = child[stream];
      if (out) createInterface({ input: out }).on("line", (line) => o.log("workerd_log", { worker: slot.id, stream, line: line.slice(0, MAX_LOG_LINE) }));
    }
    const control = child.stdio[3] as Readable | null | undefined; // a socketpair: duplex, we only read
    if (control) {
      createInterface({ input: control }).on("line", (line) => {
        let msg: { event?: string; socket?: string; port?: number };
        try { msg = JSON.parse(line); } catch { return; }
        if (msg.event !== "listen" || msg.socket !== socket || !Number.isInteger(msg.port)) return;
        // Over TCP the port is the address; on a unix socket workerd reports 0.
        if (slot.abstractName || msg.port! > 0) this.#ready(slot, child, msg.port!);
      });
    }

    let gone = false;
    const onGone = (code: number | null, signal: NodeJS.Signals | null, error?: Error) => {
      if (gone) return; // 'error' and 'exit' can both fire
      gone = true;
      this.#gone(slot, child, code, signal, error);
    };
    child.on("exit", (code, signal) => onGone(code, signal));
    child.on("error", (error) => onGone(null, null, error));

    slot.startupTimer = setTimeout(() => {
      o.log("workerd_recycle", { worker: slot.id, reason: "startup timeout" });
      child.kill("SIGKILL");
    }, o.startupTimeoutMs ?? 30_000);
    slot.startupTimer.unref();
  }

  #ready(slot: Slot, child: ChildProcess, port: number): void {
    if (slot.child !== child || slot.state !== "starting") return;
    clearTimeout(slot.startupTimer);
    slot.state = "ready";
    slot.url = slot.abstractName ? `http://${slot.abstractName}` : `http://127.0.0.1:${port}`;
    slot.readyAt = Date.now();
    slot.startupFailures = 0;
    this.#o.log("workerd_ready", { worker: slot.id, pid: child.pid, address: slot.abstractName ? `unix-abstract:${slot.abstractName}` : `127.0.0.1:${port}` });
    this.#firstReady.resolve();
    this.#pump();
  }

  #gone(slot: Slot, child: ChildProcess, code: number | null, signal: NodeJS.Signals | null, error?: Error): void {
    clearTimeout(slot.startupTimer);
    if (slot.child !== child) return;
    slot.child = undefined;
    slot.state = "down";
    slot.url = undefined;
    slot.inFlight = 0;
    slot.gen++; // leases on the dead child must not count against whatever starts next
    if (this.#stopping) return;

    const o = this.#o;
    const lived = slot.readyAt ? Date.now() - slot.readyAt : 0;
    const neverReady = slot.readyAt === undefined;
    slot.shortLives = lived >= (o.stableMs ?? 10_000) ? 1 : slot.shortLives + 1;
    if (neverReady) slot.startupFailures++;

    const { min, max } = o.backoffMs ?? { min: 250, max: 10_000 };
    const delay = Math.min(max, min * 2 ** (slot.shortLives - 1));
    o.log("workerd_exit", { worker: slot.id, code, signal, error: error?.message, livedMs: lived, restartInMs: delay });

    if (neverReady && slot.startupFailures >= (o.maxStartupFailures ?? 5)) {
      this.#giveUp(new Error(`worker ${slot.id} failed to start ${slot.startupFailures} times in a row (last exit: code ${code}, signal ${signal})`));
      return;
    }
    slot.timer = setTimeout(() => this.#spawn(slot), delay);
  }

  /** Takes a child out of rotation at once and kills it; the exit handler restarts it. */
  #recycle(slot: Slot, reason: string): void {
    this.#o.log("workerd_recycle", { worker: slot.id, reason });
    slot.state = "down";
    slot.url = undefined;
    slot.inFlight = 0;
    slot.gen++;
    slot.child?.kill("SIGKILL");
  }

  #giveUp(error: Error): void {
    if (this.#fatal) return;
    this.#fatal = true;
    this.#firstReady.reject(error);
    this.#o.onFatal(error);
  }
}
