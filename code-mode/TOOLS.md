## Tool examples

These use the sample tools; they are specific to this server.

Single call (the common case):

    export function run(tools) {
      return tools.lookup("user:1");
    }

Single call, shaped:

    export async function run(tools) {
      const user = await tools.lookup("user:1");
      return user && { name: user.name };
    }

Sequential pipeline:

    export async function run(tools) {
      const sum = await tools.add(40, 2);
      return { sum, doubled: await tools.multiply(sum, 2) };
    }

Fan-out in parallel, then reduce (one round trip instead of N):

    export async function run(tools) {
      const users = await Promise.all(
        [1, 2, 3, 4].map((id) => tools.lookup(`user:${id}`)),
      );
      const found = users.filter(Boolean);
      return { count: found.length, names: found.map((u) => u.name) };
    }

Handle a tool failing without losing the whole run:

    export async function run(tools) {
      try { return { value: await tools.add("x", 1) }; }
      catch (e) { return { error: String(e) }; }
    }

## Tips for these tools

- `lookup` returns `null` for unknown keys, so filter before using results.
