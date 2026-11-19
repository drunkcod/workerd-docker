// Joins the emitted .d.ts files into the single text served at /code/types.
//
// `tsc` emits one .d.ts per source file, and the agent should see one file. So
// starting from the entry declaration files we follow their relative imports
// (`import type { Foo } from "./foo"`), inline each imported file once, and drop
// the import lines. This is textual on purpose: TypeScript 7 has no JS compiler
// API for a declaration bundler to use.
//
// Supported: named imports of local modules (no renames, namespaces or default
// imports), and nested local imports. Reported as errors with a message that
// says what to change: imports of npm packages (the agent could not resolve
// them), `import("...")` types, `export ... from` re-exports, and two modules
// declaring the same top-level name.
import path from "node:path";

const CLAUSE = String.raw`(?:[\w$]+[ \t]*,[ \t]*)?(?:\{[^}]*\}|\*(?:[ \t]+as[ \t]+[\w$]+)?|[\w$]+)`;
const IMPORT = new RegExp(
  String.raw`^[ \t]*(import|export)[ \t]+(type[ \t]+)?(${CLAUSE})[ \t]+from[ \t]*["']([^"']+)["'];?[ \t]*\n?`,
  "gm",
);
const DECL = /^(?:export\s+)?(?:declare\s+)?(?:abstract\s+)?(?:class|interface|type|const|let|var|function|enum|namespace)\s+([A-Za-z_$][\w$]*)/gm;

/**
 * @param entries  declaration files to start from, relative to dist (e.g. "tools.d.ts"),
 *                 in output order
 * @param read     returns a file's text, or undefined if it does not exist
 */
export function bundleTypes(entries, read) {
  const done = new Set();
  const parts = [];
  const declaredIn = new Map(); // top-level name -> file

  const resolve = (from, spec) => {
    const base = path.posix.join(path.posix.dirname(from), spec.replace(/\.[cm]?js$/, ""));
    return [`${base}.d.ts`, `${base}/index.d.ts`].find((f) => read(f) !== undefined);
  };

  function visit(file) {
    if (done.has(file)) return;
    done.add(file);
    const text = read(file);
    if (text === undefined) throw new Error(`missing declaration file ${file}`);

    const body = text.replace(IMPORT, (stmt, kw, _type, clause, spec) => {
      if (!spec.startsWith(".")) {
        throw new Error(
          `${file} imports "${spec}", which is not a local file. The agent cannot resolve package ` +
            `types: define what your public signatures need in your own source instead.`,
        );
      }
      if (kw === "export") {
        throw new Error(
          `${file} re-exports from "${spec}". Re-exports are not supported in the agent types; ` +
            `declare or import the names directly.`,
        );
      }
      const names = clause.trim();
      if (!/^\{[^}]*\}$/.test(names) || /\bas\b/.test(names)) {
        throw new Error(
          `${file}: unsupported import \`${stmt.trim()}\`. Use plain named imports ` +
            `(\`import type { Name } from "${spec}"\`), without renames, namespaces or defaults.`,
        );
      }
      const target = resolve(file, spec);
      if (!target) throw new Error(`${file} imports "${spec}", but no declaration file was emitted for it.`);
      visit(target);
      return "";
    });

    if (/\bimport\(/.test(body)) {
      throw new Error(`${file} uses an import("...") type; import the type by name instead.`);
    }

    for (const m of body.matchAll(DECL)) {
      const prev = declaredIn.get(m[1]);
      if (prev && prev !== file) {
        throw new Error(`"${m[1]}" is declared in both ${prev} and ${file}; rename one so the agent types stay in one scope.`);
      }
      declaredIn.set(m[1], file);
    }
    parts.push({ file, text: body.replace(/^export \{\};\n/gm, "") });
  }

  for (const e of entries) visit(e);

  // Keep the file's header comment (`/*! ... */`) first, then entry order.
  const rank = (p) => (p.text.includes("/*!") ? 0 : 1);
  parts.sort((a, b) => rank(a) - rank(b));
  return parts.map((p) => p.text.trim()).join("\n\n") + "\n";
}
