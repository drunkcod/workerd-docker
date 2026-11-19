import assert from "node:assert/strict";
import { test } from "node:test";
import { bundleTypes } from "./bundle-types.mjs";

const files = (o) => (f) => o[f];

test("inlines a local import once and drops the import line", () => {
  const out = bundleTypes(["tools.d.ts"], files({
    "tools.d.ts": 'import type { A } from "./a";\nexport declare class Tools { x(): A }\n',
    "a.d.ts": 'import type { B } from "./b";\nexport interface A { b: B }\nexport {};\n',
    "b.d.ts": "export interface B { n: number }\n",
  }));
  assert.ok(!/\bimport\b/.test(out));
  assert.ok(!/export \{\}/.test(out));
  for (const name of ["interface A", "interface B", "class Tools"]) assert.ok(out.includes(name), name);
  assert.equal(out.match(/interface B/g).length, 1);
});

test("follows ../ paths and index files", () => {
  const out = bundleTypes(["tools.d.ts"], files({
    "tools.d.ts": 'import type { A } from "./lib/a.js";\nimport type { C } from "./c";\nexport declare class Tools {}\n',
    "lib/a.d.ts": 'import type { D } from "../d";\nexport interface A { d: D }\n',
    "d.d.ts": "export interface D {}\n",
    "c/index.d.ts": "export interface C {}\n",
  }));
  for (const name of ["interface A", "interface D", "interface C"]) assert.ok(out.includes(name), name);
});

test("handles multi-line import lists and cycles", () => {
  const out = bundleTypes(["a.d.ts", "b.d.ts"], files({
    "a.d.ts": 'import type {\n  B1,\n  B2\n} from "./b";\nexport interface A { b: B1 }\n',
    "b.d.ts": 'import type { A } from "./a";\nexport interface B1 { a: A }\nexport interface B2 {}\n',
  }));
  assert.ok(!/\bimport\b/.test(out));
});

test("keeps the /*! header comment first", () => {
  const out = bundleTypes(["tools.d.ts", "protocol.d.ts"], files({
    "tools.d.ts": "export declare class Tools {}\n",
    "protocol.d.ts": '/*!\n * header\n */\nimport type { Tools } from "./tools";\nexport type Run = (t: Tools) => void;\n',
  }));
  assert.ok(out.startsWith("/*!"));
});

test("rejects package imports", () => {
  assert.throws(
    () => bundleTypes(["tools.d.ts"], files({ "tools.d.ts": 'import type { Z } from "zod";\nexport declare class Tools { a: Z }\n' })),
    /not a local file/,
  );
});

test("rejects renames, namespaces, defaults, re-exports, import() types", () => {
  const tools = (src) => () => bundleTypes(["tools.d.ts"], files({ "tools.d.ts": src, "a.d.ts": "export interface A {}\n" }));
  assert.throws(tools('import type { A as B } from "./a";\n'), /unsupported import/);
  assert.throws(tools('import type * as ns from "./a";\n'), /unsupported import/);
  assert.throws(tools('import type A from "./a";\n'), /unsupported import/);
  assert.throws(tools('export type { A } from "./a";\n'), /re-exports/);
  assert.throws(tools("export declare const x: import('./a').A;\n"), /import\(/);
});

test("rejects name collisions and missing files", () => {
  assert.throws(
    () => bundleTypes(["tools.d.ts"], files({
      "tools.d.ts": 'import type { A } from "./a";\nexport interface A {}\n',
      "a.d.ts": "export interface A {}\n",
    })),
    /declared in both/,
  );
  assert.throws(
    () => bundleTypes(["tools.d.ts"], files({ "tools.d.ts": 'import type { A } from "./gone";\n' })),
    /no declaration file/,
  );
});
