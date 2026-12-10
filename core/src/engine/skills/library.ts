import { AGENTS, type AgentId, type SkillListing } from "@comet/protocol"
import { readFile } from "node:fs/promises"
import { homedir } from "node:os"
import { join } from "node:path"
import { spawn } from "../../platform/environment"
import { textEnd } from "../../platform/text"
import { skillDescription } from "./frontmatter"

// Pinned, because Comet reads the JSON that `skills ls` prints.
const SKILLS_CLI = "skills@1.10.1"
const RUN_TIMEOUT_MS = 5 * 60_000
const ERROR_TAIL = 1000

const AGENT_FLAGS: Record<AgentId, string> = { claude: "claude-code", codex: "codex", antigravity: "antigravity" }
// The names `skills ls` gives the agents.
const AGENT_LABELS: Record<AgentId, string> = { claude: "Claude Code", codex: "Codex", antigravity: "Antigravity" }
const AGENT_NAMES: Readonly<Record<string, AgentId>> = Object.fromEntries(AGENTS.map((agent) => [AGENT_LABELS[agent], agent]))
const AGENT_LIST = AGENTS.map((agent) => AGENT_FLAGS[agent])

interface ListedSkill {
  readonly name: string
  readonly path: string
  readonly agents: readonly string[]
  readonly source?: string | null
}

export type SkillsCli = (args: readonly string[]) => Promise<string>

export async function listSkills(cli: SkillsCli = skillsCli): Promise<SkillListing[]> {
  const listed = JSON.parse(await cli(["ls", "-g", "--json", "-a", ...AGENT_LIST])) as ListedSkill[]
  return Promise.all(
    listed.map(async (skill) => ({
      name: skill.name,
      description: await description(skill.path),
      ...(skill.source ? { source: skill.source } : {}),
      path: skill.path,
      agents: skill.agents.flatMap((name) => (AGENT_NAMES[name] ? [AGENT_NAMES[name]] : [])),
    })),
  )
}

export async function addSkills(source: string, cli: SkillsCli = skillsCli) {
  const { from, skill } = splitSkill(source.trim())
  await cli(["add", from, "-g", "-y", "-a", ...AGENT_LIST, ...(skill ? ["--skill", skill] : [])])
  return skill ? `Installed ${skill} from ${from}.` : `Installed the skills in ${from}.`
}

export async function linkSkill(name: string, source: string, agent: AgentId, cli: SkillsCli = skillsCli) {
  if (!AGENTS.includes(agent)) throw new Error(`Comet does not know the agent ${agent}.`)
  await cli(["add", source, "-g", "-y", "-a", AGENT_FLAGS[agent], "--skill", name])
  return `${AGENT_LABELS[agent]} loads ${name} now.`
}

export function agentLabel(agent: AgentId) {
  return AGENT_LABELS[agent]
}

export async function removeSkills(names: readonly string[], cli: SkillsCli = skillsCli) {
  await cli(["remove", ...names, "-g", "-y"])
  return `Removed ${skillsNamed(names)}.`
}

export function skillsNamed(names: readonly string[]) {
  return names.length === 1 ? names[0] : `${names.length} skills`
}

export async function updateSkills(source: string | undefined, cli: SkillsCli = skillsCli) {
  await cli(["update", "-g", "-y", ...(source ? ["--source", source] : [])])
  return source ? `Updated the skills from ${source}.` : "Updated the skills."
}

// The CLI ignores `owner/repo@skill`, so Comet passes the skill as `--skill`. A `git@host:` URL has its @ before any slash.
export function splitSkill(source: string): { readonly from: string; readonly skill?: string } {
  const at = source.lastIndexOf("@")
  const slash = source.indexOf("/")
  if (slash < 0 || at < slash || at === source.length - 1) return { from: source }
  return { from: source.slice(0, at), skill: source.slice(at + 1) }
}

async function description(dir: string): Promise<string> {
  try {
    return skillDescription(await readFile(join(dir, "SKILL.md"), "utf8"))
  } catch {
    return ""
  }
}

async function skillsCli(args: readonly string[]): Promise<string> {
  let child
  try {
    // From the home folder, so the CLI never takes a project for the scope.
    child = spawn(["npx", "-y", SKILLS_CLI, ...args], { cwd: homedir(), stdin: "ignore", stdout: "pipe", stderr: "pipe", env: { NO_COLOR: "1" } })
  } catch {
    throw new Error("Comet manages skills with `npx skills`. Install Node.js, then try again.")
  }
  const timer = setTimeout(() => child.kill(), RUN_TIMEOUT_MS)
  try {
    const [output, errors, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited])
    if (code !== 0) throw new Error(textEnd((errors.trim() || output.trim() || `npx skills exited with code ${code}.`), ERROR_TAIL))
    return output
  } finally {
    clearTimeout(timer)
  }
}
