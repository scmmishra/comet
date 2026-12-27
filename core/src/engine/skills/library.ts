import { AGENTS, type AgentId, type SkillListing } from "@comet/protocol"
import { homedir } from "node:os"
import { join } from "node:path"
import { execOutput } from "../../platform/environment"
import { skillFrontmatter } from "../../platform/frontmatter"
import { textEnd } from "../../platform/text"

// Pinned, because Comet reads the JSON that `skills ls` prints; each entry pairs the `-a` flag with the label `skills ls` prints.
const SKILLS_CLI = "skills@1.10.1"
const AGENT_INFO: Record<AgentId, readonly [flag: string, label: string]> = { claude: ["claude-code", "Claude Code"], codex: ["codex", "Codex"], antigravity: ["antigravity", "Antigravity"] }
const AGENT_NAMES: Readonly<Record<string, AgentId>> = Object.fromEntries(AGENTS.map((a) => [AGENT_INFO[a][1], a]))
const AGENT_LIST = AGENTS.map((a) => AGENT_INFO[a][0])

export type SkillsCli = (args: readonly string[]) => Promise<string>
export const agentLabel = (agent: AgentId) => AGENT_INFO[agent][1]
export const skillsNamed = (names: readonly string[]) => (names.length === 1 ? names[0] : `${names.length} skills`)

export async function listSkills(cli: SkillsCli = skillsCli): Promise<SkillListing[]> {
  const listed = JSON.parse(await cli(["ls", "-g", "--json", "-a", ...AGENT_LIST])) as { name: string; path: string; agents: string[]; source?: string | null }[]
  return Promise.all(listed.map(async (s) => ({
    name: s.name, description: await Bun.file(join(s.path, "SKILL.md")).text().then((raw) => skillFrontmatter(raw).description ?? "", () => ""),
    ...(s.source ? { source: s.source } : {}), path: s.path, agents: s.agents.flatMap((n) => (AGENT_NAMES[n] ? [AGENT_NAMES[n]] : [])),
  })))
}

export async function addSkills(source: string, cli: SkillsCli = skillsCli) {
  const { from, skill } = splitSkill(source.trim())
  await cli(["add", from, "-g", "-y", "-a", ...AGENT_LIST, ...(skill ? ["--skill", skill] : [])])
  return skill ? `Installed ${skill} from ${from}.` : `Installed the skills in ${from}.`
}

export async function linkSkill(name: string, source: string, agent: AgentId, cli: SkillsCli = skillsCli) {
  if (!AGENTS.includes(agent)) throw new Error(`Comet does not know the agent ${agent}.`)
  await cli(["add", source, "-g", "-y", "-a", AGENT_INFO[agent][0], "--skill", name])
  return `${AGENT_INFO[agent][1]} loads ${name} now.`
}

export const removeSkills = async (names: readonly string[], cli: SkillsCli = skillsCli) => { await cli(["remove", ...names, "-g", "-y"]); return `Removed ${skillsNamed(names)}.` }
export const updateSkills = async (source: string | undefined, cli: SkillsCli = skillsCli) => { await cli(["update", "-g", "-y", ...(source ? ["--source", source] : [])]); return source ? `Updated the skills from ${source}.` : "Updated the skills." }

// The CLI splits a skill off only the short form, `owner/repo@skill`, so Comet passes it as `--skill`. An @ before the last slash is part of the address, and one right after it starts a folder's name.
export function splitSkill(source: string): { readonly from: string; readonly skill?: string } {
  const at = source.lastIndexOf("@"), slash = source.lastIndexOf("/")
  return slash < 0 || at <= slash + 1 || at === source.length - 1 ? { from: source } : { from: source.slice(0, at), skill: source.slice(at + 1) }
}

async function skillsCli(args: readonly string[]): Promise<string> {
  // From the home folder, so the CLI never takes a project for the scope.
  const res = await execOutput(["npx", "-y", SKILLS_CLI, ...args], { cwd: homedir(), env: { NO_COLOR: "1" }, timeout: 5 * 60_000 }).catch(() => { throw new Error("Comet manages skills with `npx skills`. Install Node.js, then try again.") })
  if (res.code !== 0) throw new Error(textEnd(res.stderr.trim() || res.stdout.trim() || `npx skills exited with code ${res.code}.`, 1000))
  return res.stdout
}
