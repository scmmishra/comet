import type { Skill } from "@comet/protocol"
import type { CodexSkill } from "./protocol"
import type { AppServer } from "./server"

const SCOPE_GROUPS: Record<CodexSkill["scope"], string> = { repo: "Project", user: "User", system: "Codex", admin: "Admin" }
const LEADING = ["Project", "User"]

export async function listSkills(server: AppServer, dir: string): Promise<readonly CodexSkill[]> {
  const { data } = await server.request<{ data: readonly { readonly skills: readonly CodexSkill[] }[] }>("skills/list", { cwds: [dir] })
  // Codex leaves a skill the user turned off out of a turn, so Comet leaves it out too.
  return data.flatMap((entry) => entry.skills).filter((skill) => skill.enabled)
}

export async function readSkills(server: AppServer, dir: string): Promise<Skill[] | null> {
  try {
    return skillsFrom(await listSkills(server, dir))
  } catch {
    return null
  }
}

export function skillsFrom(found: readonly CodexSkill[]): Skill[] {
  const skills = found.map(skill)
  const groups = [...new Set(skills.map((one) => one.group))].sort((a, b) => rank(a) - rank(b) || a.localeCompare(b))
  return skills.sort((a, b) => groups.indexOf(a.group) - groups.indexOf(b.group) || a.name.localeCompare(b.name))
}

function skill(found: CodexSkill): Skill {
  // A plugin's id is its name, then "@" and its marketplace.
  const group = found.pluginId ? `Plugin: ${found.pluginId.split("@")[0]}` : SCOPE_GROUPS[found.scope]
  return { name: found.name, description: found.description, ownProject: found.scope === "repo", group, path: found.path }
}

function rank(group: string) {
  const leading = LEADING.indexOf(group)
  if (leading >= 0) return leading
  return group.startsWith("Plugin: ") ? LEADING.length : LEADING.length + 1
}
