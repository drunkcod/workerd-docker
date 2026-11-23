// Bundles each entry point and its dependencies into one file, so the runtime image needs no
// node_modules: dist/server.js (the front door alone) and dist/combined.js (the front door that
// also supervises workerd children).
import { build } from "esbuild";

await build({
  entryPoints: ["src/server.ts", "src/combined.ts"],
  outdir: "dist",
  bundle: true,
  platform: "node",
  format: "esm",
  target: ["es2025", "node26"],
  // Some bundled dependencies are CommonJS and call require().
  banner: {
    js: 'import { createRequire } from "node:module"; const require = createRequire(import.meta.url);',
  },
  logLevel: "info",
});
