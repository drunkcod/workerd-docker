# Code Mode: instructions for agents

`POST /code` is the **only** way to use the tools. There is no separate
per-tool endpoint: every tool call, including a single one, goes through Code
Mode. You write a small JavaScript module, it runs next to the tools, and the
value it returns comes back in the response.

## Always use it, even for one call

Do not look for a direct way to call a tool; submit code instead. A single call
is just a one-line module:

    export function run(tools) {
      return tools.someTool("arg");
    }
    # {"result": ...}

Because the code runs next to the tools, only what you `return` passes through
your context. That makes it the right place to shape results:

- pick only the fields you need instead of returning whole records;
- filter, sort, group, count or total in code instead of reading raw rows;
- fan out many calls and return one summary (loops, `Promise.all`);
- feed one tool's output into the next without round trips.

Shaping the response is expected, not optional. Return the answer, not the
data you used to compute it.

## How to call it

Every request to `/code`, `/code/types`, `/code/instructions` and `/code/config` must carry
`Authorization: Bearer <token>`. A missing or invalid token gets `401`.

First fetch the exact tool signatures (they can change):

    GET /code/types

`GET /code/config` returns the service limits as JSON (`CodeModeConfig` in
`/code/types`): `maxSubmissionBytes` and `wallLimitMs`.

Then POST the code of **one self-contained ES module** as the request body
(plain text, not JSON). It must export a function named `run` that receives
`tools`:

    curl -s localhost:8080/code -H "Authorization: Bearer $TOKEN" -d 'export function run(tools) {
      return { answer: tools.someTool("arg") };
    }'
    # {"result":{"answer":...}}

Rules:

1. The body is a module with `export function run(tools) { ... }`.
   `run` may be `async` (`export async function run(tools) { ... }`).
   Helper functions and constants can live at the top level of the module.
2. The module must be self-contained: it cannot `import` anything. Everything
   you can use is `tools` plus standard JS built-ins (Math, JSON, Date, Map,
   Promise, ...).
3. Every tool call is asynchronous. Use `await`, `Promise.all`, etc.
   Promises left inside the returned value (top level, arrays, plain objects)
   are awaited for you, so the example above works without `await`.
4. Return something small and JSON-serializable (a `BigInt` or a cycle is a
   `400`). That is what you will see.
   Summarise inside the code, don't return raw dumps.
5. The sandbox has **no network**, no `eval`/`new Function`, and no access to
   anything except `tools`.

## Responses

Every response from `/code` has one of two JSON shapes (`CodeModeSuccess` and
`CodeModeError` in `/code/types`):

- `200` `{"result": <value>}` where `undefined` becomes `null`.
- Anything else is `{"error": "...", "stack"?: "...", "details"?: {...}}`.
  `details` is optional structured context, e.g. `{"name": "TypeError",
  "line": 3, "column": 12}` (`line`/`column` are within the module you sent):
  - `400`: your code threw (including an error thrown by a tool), failed to
    parse, or the module does not export `run`. When your code threw, `stack`
    has frames in `submission.js` with line numbers matching the code you
    sent. Read the message, fix the code, resubmit.
  - `401`: missing or invalid bearer token.
  - `404`: no such route.
  - `405`: you used the wrong HTTP method (`POST` to run code).
  - `413`: the module is larger than `maxSubmissionBytes` (see `GET /code/config`).

  - `504`: the run exceeded the wall-clock limit.
  - `500`: the service itself is misconfigured. Not your code's fault.

## Tips

- Tool names and argument types are in `/code/types`; follow them exactly.
- Start small, check the shape of the data, then build up. Errors come back
  with a stack, so iterating is cheap.
