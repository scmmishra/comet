import type { SlashCommand } from "@anthropic-ai/claude-agent-sdk"
import type { Skill } from "@comet/protocol"
import { existsSync } from "node:fs"
import { join } from "node:path"
import { readJsonFile } from "../../platform/data-files"
import { configDir, probe } from "./runtime"

// Claude Code ends a description with the skill's source, such as " (user)", and starts a plugin's with "(figma) ".
const SOURCE_GROUPS: Record<string, string> = { user: "User", "claude.ai sync": "claude.ai" }
const BUILT_IN = "Claude Code", PLUGIN_GROUP = "Plugin: ", OTHER = "Other"

export const readSkills = async (dir: string): Promise<Skill[] | null> => {
  const commands = await probe(dir, (running) => running.supportedCommands())
  return commands ? withFiles(dir, skillsFrom(commands)) : null
}

export function skillsFrom(commands: readonly SlashCommand[]): Skill[] {
  const skills = commands.map((cmd): Skill => {
    // An older Claude Code sends a plugin's unquoted YAML `argument-hint: [a|b]` as an array, though the SDK types it as text.
    const hint = typeof (cmd.argumentHint as unknown) === "string" && cmd.argumentHint ? { argumentHint: cmd.argumentHint } : {}
    if (cmd.builtin) return { name: cmd.name, description: cmd.description, ...hint, builtin: true, ownProject: false, group: BUILT_IN }
    const plugin = /^\(([^()]+)\)\s*/.exec(cmd.description)
    if (plugin) return { name: cmd.name, description: cmd.description.slice(plugin[0].length), ...hint, ownProject: false, group: `${PLUGIN_GROUP}${plugin[1]}` }
    const source = /\s*\(([^()]+)\)\s*$/.exec(cmd.description), from = source?.[1]
    return { name: cmd.name, description: source ? cmd.description.slice(0, source.index) : cmd.description, ...hint, ownProject: from === "project", group: from ? (SOURCE_GROUPS[from] ?? from) : OTHER }
  })
  const known = Object.values(SOURCE_GROUPS)
  const rank = (g: string) => (g === BUILT_IN ? -1 : known.includes(g) ? known.indexOf(g) : g.startsWith(PLUGIN_GROUP) ? 10 : g === OTHER ? 30 : 20)
  const groups = [...new Set(skills.map((s) => s.group))].sort((a, b) => rank(a) - rank(b) || a.localeCompare(b))
  return skills.sort((a, b) => groups.indexOf(a.group) - groups.indexOf(b.group))
}

// Claude Code does not say where a skill lives, so Comet looks in the project's .claude folder, the user's, and the plugin's install folder.
export function withFiles(dir: string, skills: readonly Skill[], root = configDir()): Skill[] {
  const raw = readJsonFile<{ plugins?: Record<string, readonly { installPath?: string }[]> }>(join(root, "plugins", "installed_plugins.json"))
  // A plugin is listed as its name, then "@" and its marketplace.
  const plugins = new Map(Object.entries(raw?.plugins ?? {}).flatMap(([id, installs]) => (installs[0]?.installPath ? [[id.split("@")[0]!, installs[0].installPath] as const] : [])))
  // A command in a subfolder is named with a colon, such as "frontend:component".
  const inFolder = (folder: string, name: string) => [join(folder, "skills", name, "SKILL.md"), join(folder, "commands", `${name.replaceAll(":", "/")}.md`)]
  return skills.map((skill) => {
    if (skill.builtin) return skill
    const plugin = skill.group.startsWith(PLUGIN_GROUP) ? skill.group.slice(PLUGIN_GROUP.length) : undefined, base = plugin ? plugins.get(plugin) : undefined
    const files = plugin ? (base ? inFolder(base, skill.name.startsWith(`${plugin}:`) ? skill.name.slice(plugin.length + 1) : skill.name) : []) : [join(dir, ".claude"), root].flatMap((f) => inFolder(f, skill.name))
    const path = files.find((f) => existsSync(f))
    return path ? { ...skill, path } : skill
  })
}
