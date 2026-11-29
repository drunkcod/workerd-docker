// The worker's instructions, served as an MCP skill (SEP-2640, the SDK's skills
// extension) instead of a tool. One skill, `code-mode`; its SKILL.md is the worker's
// GET /code/instructions with frontmatter in front. The text is fetched per read with
// the caller's token (the worker is the only thing that validates it), so nothing is
// cached here and the entry's files are "dynamic".
import type { Skill, SkillReadResult, SkillSource } from "@modelcontextprotocol/server/ext/skills";
import type { ToolHandlers } from "./handlers.ts";

export const SKILL_NAME = "code-mode";
export const SKILL_URI = `skill://${SKILL_NAME}/SKILL.md`;

const FRONTMATTER = {
  name: SKILL_NAME,
  description:
    "How to write code-mode modules for the exec tool: the module contract, the sandbox's limits, and tool examples. " +
    "Read before using exec.",
};

const ENTRY: Skill = { uri: SKILL_URI, frontmatter: FRONTMATTER, resources: "dynamic" };

// JSON strings are valid YAML double-quoted scalars, so JSON.stringify is the escaping.
const withFrontmatter = (body: string) =>
  `---\n${Object.entries(FRONTMATTER).map(([k, v]) => `${k}: ${JSON.stringify(v)}`).join("\n")}\n---\n\n${body}`;

/** A skill source for one request: reads go to the worker through that request's handlers. */
export function codeModeSkills(handlers: ToolHandlers): SkillSource {
  return {
    list: async () => ({ skills: [ENTRY] }),
    get: async (uri) => (uri === SKILL_URI ? ENTRY : undefined),
    read: async (uri): Promise<SkillReadResult | undefined> => {
      if (uri !== SKILL_URI) return undefined;
      const { text, isError } = await handlers.instructionsText();
      // A worker failure must not become a skill that looks fine.
      if (isError) throw new Error(text);
      return { text: withFrontmatter(text), mimeType: "text/markdown" };
    },
  };
}
