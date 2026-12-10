import type { Skill } from "@comet/protocol"
import type { CodexSkill } from "./protocol"
import type { AppServer } from "./server"

const SCOPE_GROUPS: Record<CodexSkill["scope"], string> = { repo: "Project", user: "User", system: "Codex", admin: "Admin" }
const LEADING = ["Project", "User"]
const rank = (g: string) => { const i = LEADING.indexOf(g); return i >= 0 ? i : g.startsWith("Plugin: ") ? LEADING.length : LEADING.length + 1 }

// Codex leaves a skill the user turned off out of a turn, so Comet leaves it out too.
export const listSkills = async (server: AppServer, dir: string): Promise<readonly CodexSkill[]> =>
  (await server.request<{ data: readonly { readonly skills: readonly CodexSkill[] }[] }>("skills/list", { cwds: [dir] })).data.flatMap((e) => e.skills).filter((s) => s.enabled)
export const readSkills = (server: AppServer, dir: string): Promise<Skill[] | null> => listSkills(server, dir).then(skillsFrom, () => null)
export function skillsFrom(found: readonly CodexSkill[]): Skill[] {
  // A plugin's id is its name, then "@" and its marketplace.
  const skills: Skill[] = found.map((s) => ({ name: s.name, description: s.description, ownProject: s.scope === "repo", path: s.path, group: s.pluginId ? `Plugin: ${s.pluginId.split("@")[0]}` : SCOPE_GROUPS[s.scope] }))
  const groups = [...new Set(skills.map((s) => s.group))].sort((a, b) => rank(a) - rank(b) || a.localeCompare(b))
  return skills.sort((a, b) => groups.indexOf(a.group) - groups.indexOf(b.group) || a.name.localeCompare(b.name))
}
