// The tool surface available to submitted code. This file is the seam for a
// fork: replace its contents with your own `Tools` class (and the types its
// methods use) and the rest of the service stays as is. Also edit TOOLS.md,
// the tool-specific examples appended to the agent instructions.
//
// Contract
// - Export a class named `Tools`. Its public methods are the tools: each must
//   be async, take and return JSON-serializable values, and is exposed to
//   submissions over RPC. Inherited methods count. Methods whose names start
//   with `_` stay private to the class (a TypeScript `private` modifier is not
//   enough: it does not exist at runtime).
// - The constructor may take `(ctx, env)`. `ctx.props.sub` is the verified
//   token subject (see src/internal/auth.ts); `env` holds the worker bindings
//   (worker.capnp, src/internal/env.ts). A fresh instance serves each
//   submission, so instance fields are per request; module-level state is
//   shared across requests in the same isolate.
// - Anything thrown by a tool, message included, is returned to the agent
//   verbatim. Don't put secrets or internals in error messages.
// - This file may import other local files (helpers, data, types). Exported
//   declarations reach the agent (GET /code/types), and so do the local types
//   they use, which are inlined from those files. Unexported declarations and
//   those tagged with the internal JSDoc tag do not. Types from npm packages
//   cannot be inlined, so don't use them in public signatures (the build fails
//   and says so). Use plain named imports (`import type { Name } from "./x"`).
//   These `//` comments are not emitted.
// - Keep imports of runtime-specific modules (`cloudflare:workers`) out of
//   anything the public types reach.

/** A user record, as returned by `tools.lookup`. */
export interface User {
  id: number;
  name: string;
  role: string;
}

/**
 * The tools object passed to your `run` function. Every method is
 * asynchronous because it is a remote call. Use `await`, or just return the
 * promise: unresolved promises in the returned value (top level, arrays and
 * plain objects) are awaited for you.
 */
export class Tools {
  private readonly _sub: string | null;

  /** @internal */
  constructor(ctx: { props?: unknown }) {
    const sub = (ctx.props as { sub?: unknown } | undefined)?.sub;
    this._sub = typeof sub === "string" ? sub : null;
  }

  /** Returns the subject of your bearer token, or null if it has none. */
  async whoami(): Promise<string | null> {
    return this._sub;
  }

  /** Returns a + b. Throws TypeError if either argument is not a number. */
  async add(a: number, b: number): Promise<number> {
    return num("a", a) + num("b", b);
  }

  /** Returns a * b. Throws TypeError if either argument is not a number. */
  async multiply(a: number, b: number): Promise<number> {
    return num("a", a) * num("b", b);
  }

  /**
   * Looks up a record in a mock database. Known keys: "user:1", "user:2",
   * "user:3". Returns null for an unknown key.
   */
  async lookup(key: string): Promise<User | null> {
    const row = MOCK_DB[key];
    if (!row) return null;
    return this._publicView(row);
  }

  /** @internal Names starting with `_` are not tools; this is not exposed over RPC. */
  private _publicView(row: UserRow): User {
    const { passwordHash: _omit, ...user } = row; // never leaves the worker
    return user;
  }
}

// ---------------------------------------------------------------------------
// Internals (not exported, so never emitted into tools.d.ts)
// ---------------------------------------------------------------------------

/** Full database row; includes fields the agent must not see. */
interface UserRow extends User {
  passwordHash: string;
}

const MOCK_DB: Record<string, UserRow> = {
  "user:1": { id: 1, name: "Ada Lovelace", role: "engineer", passwordHash: "x1" },
  "user:2": { id: 2, name: "Alan Turing", role: "researcher", passwordHash: "x2" },
  "user:3": { id: 3, name: "Grace Hopper", role: "admiral", passwordHash: "x3" },
};

function num(name: string, v: unknown): number {
  if (typeof v !== "number" || Number.isNaN(v)) {
    throw new TypeError(`${name} must be a number, got ${typeof v}`);
  }
  return v;
}
