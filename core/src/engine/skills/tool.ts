import type { CometTool, ToolGroup } from "../mcp/tool"
import type { SkillsRegistry } from "./registry"

export const LOAD_SKILL: CometTool = {
  name: "load_skill",
  autoApproved: true,
  description: "Loads the full `SKILL.md` instructions and directory path for one of the available skills.",
  inputSchema: {
    type: "object",
    properties: {
      name: { type: "string", description: "The skill name from `<available_skills>`." },
    },
    required: ["name"],
    additionalProperties: false,
  },
  summary: (input) => (typeof input.name === "string" ? input.name.trim() : ""),
  label: (summary, done) => (summary ? `${done ? "Loaded" : "Loading"} skill ${summary}` : done ? "Loaded skill" : "Loading skill"),
}

/** Serves Comet's unified `load_skill` tool and `<available_skills>` index over `/mcp`. */
export function skillTools(registry: SkillsRegistry, dir: string, catalogText: string): ToolGroup {
  const instructions = catalogText
    ? `Call \`load_skill(name)\` to read the full instructions and directory of a skill before following it.\n${catalogText}`
    : "Call `load_skill(name)` when the user asks you to use a named Comet skill."

  return {
    instructions,
    tools: [LOAD_SKILL],
    async call(_toolName, input) {
      const name = typeof input.name === "string" ? input.name.trim() : ""
      if (!name) return { text: "`name` is required.", isError: true }
      const found = await registry.find(dir, name)
      if (!found) {
        const available = (await registry.list(dir)).map((skill) => skill.name)
        return {
          text: `No skill named "${name}" was found.${available.length ? ` Available skills: ${available.join(", ")}.` : " No skills are currently available."}`,
          isError: true,
        }
      }
      return {
        text: [`# Skill: ${found.skill.name}`, `Directory: ${found.dir}`, "", found.body].join("\n"),
      }
    },
  }
}
