// Tells @cloudflare/workers-types what the main module exports, which types
// `ctx.exports` (the loopback stubs, e.g. `ctx.exports.ToolsRpc`).
declare namespace Cloudflare {
  interface GlobalProps {
    mainModule: typeof import("../app");
  }
}
