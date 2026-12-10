import type { SlashCommand } from "@anthropic-ai/claude-agent-sdk"
import type { Skill } from "@comet/protocol"
import { probe } from "./probe"
import { withFiles } from "./skill-files"

// Claude Code ends a description with the skill's source, such as " (user)", and starts a plugin's with "(figma) ".
const SOURCE_SUFFIX = /\s*\(([^()]+)\)\s*$/
const PLUGIN_PREFIX = /^\(([^()]+)\)\s*/
const PROJECT_SOURCE = "project"
const SOURCE_GROUPS: Record<string, string> = { user: "User", "claude.ai sync": "claude.ai" }
const OTHER = "Other"
const BUILT_IN = "Claude Code"

export async function readSkills(dir: string): Promise<Skill[] | null> {
  const commands = await probe(dir, (running) => running.supportedCommands())
  return commands ? withFiles(dir, skillsFrom(commands)) : null
}

export function skillsFrom(commands: readonly SlashCommand[]): Skill[] {
  const skills = commands.map(skill)
  const groups = [...new Set(skills.map((found) => found.group))].sort((a, b) => rank(a) - rank(b) || a.localeCompare(b))
  return skills.sort((a, b) => groups.indexOf(a.group) - groups.indexOf(b.group))
}

function skill(command: SlashCommand): Skill {
  // An older Claude Code sends a plugin's unquoted YAML `argument-hint: [a|b]` as an array, though the SDK types it as text.
  const argumentHint: unknown = command.argumentHint
  const hint = typeof argumentHint === "string" && argumentHint ? { argumentHint } : {}
  if (command.builtin) return { name: command.name, description: command.description, ...hint, builtin: true, ownProject: false, group: BUILT_IN }
  const plugin = PLUGIN_PREFIX.exec(command.description)
  if (plugin) return { name: command.name, description: command.description.slice(plugin[0].length), ...hint, ownProject: false, group: `Plugin: ${plugin[1]}` }
  const source = SOURCE_SUFFIX.exec(command.description)
  const description = source ? command.description.slice(0, source.index) : command.description
  const from = source?.[1]
  return { name: command.name, description, ...hint, ownProject: from === PROJECT_SOURCE, group: from ? (SOURCE_GROUPS[from] ?? from) : OTHER }
}

function rank(group: string) {
  if (group === BUILT_IN) return -1
  const known = Object.values(SOURCE_GROUPS).indexOf(group)
  if (known >= 0) return known
  if (group.startsWith("Plugin: ")) return 10
  return group === OTHER ? 30 : 20
}
