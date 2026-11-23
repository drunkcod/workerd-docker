// Bundles src/app.ts into the single deployable dist/worker.js.
// Run `npm run build:types` first (the `build` script does); it produces
// dist/*.d.ts, which get joined and embedded so the worker can serve them at /code/types.
import { build } from "esbuild";
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { bundleTypes } from "./scripts/bundle-types.mjs";
import path from "node:path";

// `import text from "./file.ext?raw"` embeds the file as a string.
const raw = {
  name: "raw",
  setup(b) {
    b.onResolve({ filter: /\?raw$/ }, (a) => ({
      path: path.resolve(a.resolveDir, a.path.slice(0, -"?raw".length)),
      namespace: "raw",
    }));
    b.onLoad({ filter: /.*/, namespace: "raw" }, async (a) => ({
      contents: await readFile(a.path, "utf8"),
      loader: "text",
      watchFiles: [a.path],
    }));
  },
};

// The agent sees one file: the emitted .d.ts files joined (see
// scripts/bundle-types.mjs). tools.ts may import other local files; the types its
// public signatures use are pulled in.
async function agentTypesText() {
  const read = (f) => {
    try {
      return readFileSync(new URL(`./dist/${f}`, import.meta.url), "utf8");
    } catch {
      return undefined;
    }
  };
  let text;
  try {
    text = bundleTypes(["internal/protocol.d.ts", "tools.d.ts"], read);
  } catch (e) {
    throw new Error(`cannot build the agent types (src/tools.ts): ${e.message}`);
  }
  // Don't trust the joiner: have tsc check that the result stands on its own
  // (no unresolved names, no duplicates). It is also the file the agent gets.
  const out = new URL("./dist/code-mode-types.d.ts", import.meta.url);
  writeFileSync(out, text);
  const tsc = spawnSync(
    "node_modules/.bin/tsc",
    ["--noEmit", "--strict", "--ignoreConfig", "dist/code-mode-types.d.ts"],
    { encoding: "utf8" },
  );
  if (tsc.status !== 0) {
    throw new Error(`the joined agent types do not compile on their own:\n${tsc.stdout}${tsc.stderr}`);
  }
  return text;
}

const agentTypes = {
  name: "agent-types",
  setup(b) {
    b.onResolve({ filter: /^agent-types:tools$/ }, (a) => ({
      path: a.path,
      namespace: "agent-types",
    }));
    b.onLoad({ filter: /.*/, namespace: "agent-types" }, async () => ({
      contents: await agentTypesText(),
      loader: "text",
    }));
  },
};

await build({
  entryPoints: ["src/app.ts"],
  outfile: "dist/worker.js",
  bundle: true,
  format: "esm",
  target: "es2025",
  minify: true,
  external: ["cloudflare:workers"],
  plugins: [raw, agentTypes],
  logLevel: "info",
});
