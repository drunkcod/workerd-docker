// Raw text imports (`import x from "./file?raw"`), resolved by build.mjs.
declare module "*?raw" {
  const text: string;
  export default text;
}
// The generated, agent-facing type file (dist/tools.d.ts), embedded as text.
declare module "agent-types:tools" {
  const text: string;
  export default text;
}
