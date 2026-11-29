const esc = (s: string): string =>
  s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

const layout = (title: string, body: string): string => `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>${esc(title)}</title>
<style>
  :root { color-scheme: light dark; --fg: #1b1f24; --bg: #fff; --muted: #59636e; --line: #d0d7de; --accent: #0969da; --bad: #cf222e; }
  @media (prefers-color-scheme: dark) { :root { --fg: #e6edf3; --bg: #0d1117; --muted: #8b949e; --line: #30363d; --accent: #4493f8; --bad: #ff7b72; } }
  body { margin: 0; background: var(--bg); color: var(--fg); font: 16px/1.5 system-ui, sans-serif; }
  main { max-width: 34rem; margin: 0 auto; padding: 2rem 1rem; }
  h1 { font-size: 1.4rem; margin: 0 0 1rem; }
  p, li { color: var(--muted); }
  code { font: 0.9em ui-monospace, monospace; color: var(--fg); background: color-mix(in srgb, var(--line) 40%, transparent); padding: 0.1em 0.3em; border-radius: 4px; }
  .dest { word-break: break-all; color: var(--fg); }
  textarea { width: 100%; box-sizing: border-box; min-height: 7rem; padding: 0.6rem; font: 0.85rem ui-monospace, monospace; color: var(--fg); background: var(--bg); border: 1px solid var(--line); border-radius: 6px; }
  .row { display: flex; gap: 0.6rem; margin-top: 1rem; }
  button { font: inherit; padding: 0.5rem 1rem; border-radius: 6px; border: 1px solid var(--line); background: var(--bg); color: var(--fg); cursor: pointer; }
  button.primary { background: var(--accent); border-color: var(--accent); color: #fff; }
  .error { color: var(--bad); border: 1px solid var(--bad); border-radius: 6px; padding: 0.5rem 0.75rem; margin: 0 0 1rem; }
  .warn { border-left: 3px solid var(--bad); padding-left: 0.75rem; }
</style>
</head>
<body><main>${body}</main></body>
</html>
`;

export function authorizePage(o: {
  ctx: string;
  clientName: string;
  redirectUri: string;
  error?: string;
}): string {
  return layout(
    "Connect to code-mode",
    `<h1>Connect to code-mode</h1>
${o.error ? `<p class="error" role="alert">${esc(o.error)}</p>` : ""}
<p><strong>${esc(o.clientName)}</strong> wants to use the code-mode tools on your behalf.</p>
<p class="warn">Only continue if you just started this connection from your MCP client.
After you continue, you will be sent to <span class="dest">${esc(o.redirectUri)}</span>.</p>
<form method="post" action="/authorize">
  <input type="hidden" name="ctx" value="${esc(o.ctx)}">
  <label for="token">Paste your token</label>
  <textarea id="token" name="token" required autocomplete="off" autocapitalize="off" spellcheck="false" autofocus></textarea>
  <p>A bearer token minted for you, for example with <code>node scripts/mint-token.mjs me 3600</code>
  in the code-mode project, or from whatever issues credentials to your agents.</p>
  <div class="row">
    <button class="primary" type="submit">Connect</button>
    <button type="submit" name="deny" value="1" formnovalidate>Deny</button>
  </div>
</form>`,
  );
}

export function messagePage(title: string, message: string): string {
  return layout(title, `<h1>${esc(title)}</h1><p>${esc(message)}</p>`);
}

export function indexPage(o: { mcpUrl: string }): string {
  return layout(
    "code-mode front door",
    `<h1>code-mode front door</h1>
<p>An MCP server (Streamable HTTP, stateless) in front of a code-mode worker. It exposes two tools,
<code>get_types</code> and <code>exec</code>, and the worker's instructions as the
<code>code-mode</code> skill (<code>skill://code-mode/SKILL.md</code>).</p>
<p>MCP endpoint: <code class="dest">${esc(o.mcpUrl)}</code></p>
<ul>
  <li>Clients that support OAuth: add the endpoint; a page will ask you to paste a minted token.</li>
  <li>Other clients: send <code>Authorization: Bearer &lt;token&gt;</code> with every request.</li>
</ul>`,
  );
}
