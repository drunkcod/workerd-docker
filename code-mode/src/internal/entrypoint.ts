import { WorkerEntrypoint } from "cloudflare:workers";

type Ctor<T> = abstract new (ctx: ExecutionContext, env: Cloudflare.Env) => T;

/**
 * Names of the methods of `impl` that become tools: every function on the
 * prototype chain below `Object.prototype` (so inherited tools work), except
 * the constructor, accessors, and anything whose name starts with `_` or `#`.
 * That prefix is the way to keep a helper method off the RPC surface; a
 * TypeScript `private` modifier does not exist at runtime and would not.
 */
export function toolNames(impl: abstract new (...args: never[]) => object): string[] {
  const names = new Set<string>();
  for (
    let proto = impl.prototype as object | null;
    proto && proto !== Object.prototype;
    proto = Object.getPrototypeOf(proto)
  ) {
    for (const name of Object.getOwnPropertyNames(proto)) {
      if (name === "constructor" || name.startsWith("_") || name.startsWith("#")) continue;
      const d = Object.getOwnPropertyDescriptor(proto, name)!;
      if (typeof d.value === "function") names.add(name);
    }
  }
  return [...names];
}

/**
 * Builds a `WorkerEntrypoint` class that owns an instance of `impl` and
 * forwards each tool (see `toolNames`) to it, so the instance keeps its own
 * `this` and state. The result is typed `WorkerEntrypoint & T`, so the RPC
 * face stays fully typed. `impl` is constructed with `(ctx, env)`: `ctx.props`
 * carries the caller's identity (see app.ts) and `env` the worker bindings.
 * An instance lives for one RPC session, i.e. one submission.
 */
export function entrypointFrom<T extends object>(
  impl: Ctor<T>,
): new (ctx: ExecutionContext, env: Cloudflare.Env) => WorkerEntrypoint & T {
  class Entrypoint extends WorkerEntrypoint {
    #impl: T;
    constructor(ctx: ExecutionContext, env: Cloudflare.Env) {
      super(ctx, env);
      this.#impl = new (impl as new (c: ExecutionContext, e: Cloudflare.Env) => T)(ctx, env);
    }
    static forward(name: string) {
      Object.defineProperty(Entrypoint.prototype, name, {
        configurable: true,
        writable: true,
        value(this: Entrypoint, ...args: unknown[]) {
          const target = this.#impl as Record<string, (...a: unknown[]) => unknown>;
          return target[name](...args);
        },
      });
    }
  }
  for (const name of toolNames(impl)) Entrypoint.forward(name);
  return Entrypoint as never;
}
