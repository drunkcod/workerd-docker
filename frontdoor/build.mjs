// Bundles src/server.ts and its dependencies into the single file dist/server.js,
// so the runtime image needs no node_modules.
import { build } from "esbuild";

await build({
  entryPoints: ["src/server.ts"],
  outfile: "dist/server.js",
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
