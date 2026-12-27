import type { Skill } from "@comet/protocol"
import { readdir, readFile, realpath, stat } from "node:fs/promises"
import { homedir } from "node:os"
import { basename, dirname, join, resolve } from "node:path"
import { skillFrontmatter } from "../../platform/frontmatter"
import { parseJson, readJsonFile, writeJsonFileAsync } from "../../platform/data-files"
import { stringField } from "../../platform/text"
import { APP_DATA, geminiHome } from "./home"
import type { AvailableCommand } from "./protocol"

const BUILT_IN = "Antigravity", GROUPS = [BUILT_IN, "Project", "User"], MAX_BYTES = 1_000_000, MAX_TEXT = 10_000
// Of one `skills.json`, the lists and the folders it names. Of one folder, its entries. All far above any real project.
const MAX_NAMED = 50, MAX_ENTRIES = 5_000, READS_AT_ONCE = 32
type Found = Required<Pick<Skill, "name" | "description" | "ownProject" | "path">>
type Folder = readonly [path: string, ownProject: boolean]

// A project comes from anywhere, so a file it names may be a device, or fill the memory.
async function readSmall(path: string): Promise<string | undefined> {
  const info = await stat(path).catch(() => undefined)
  return info?.isFile() && info.size <= MAX_BYTES ? readFile(path, "utf8").catch(() => undefined) : undefined
}

// A `skills.json` names more folders, and other files like itself. agy takes nothing outside the project from a project's own.
async function configured(file: string, project?: string, base = project ?? dirname(file), seen = new Set<string>()): Promise<string[]> {
  if (seen.has(file) || seen.size === MAX_NAMED) return []
  seen.add(file)
  const config = parseJson<{ inherits?: unknown; entries?: unknown }>(await readSmall(file))
  const paths = (list: unknown) => (Array.isArray(list) ? list : []).flatMap((entry) => {
    const named = stringField(entry, "path"), path = named && resolve(base, named.replace(/^~(?=\/|$)/, homedir()))
    return path && (!project || path.startsWith(`${project}/`)) ? [path] : []
  })
  const inherited: string[] = []
  for (const path of paths(config?.inherits)) inherited.push(...(await configured(path, project, dirname(path), seen)))
  return [...new Set([...inherited, ...paths(config?.entries)])].slice(0, MAX_NAMED)
}

// Where agy looks, in its order: the first skill of a name counts. Its bundled skills are its own commands, so their folder is not here.
async function folders(dir: string): Promise<Folder[]> {
  const home = geminiHome(), own = (path: string): Folder => [path, true], user = (path: string): Folder => [path, false]
  return [
    user(join(home, "config", "skills")), own(join(dir, ".gemini", "skills")), user(join(home, APP_DATA, "skills")),
    own(join(dir, ".agents", "skills")), own(join(dir, ".agent", "skills")),
    ...(await configured(join(dir, ".agents", "skills.json"), dir)).map(own), ...(await configured(join(dir, ".agent", "skills.json"), dir)).map(own),
    ...(await configured(join(home, "config", "skills.json"))).map(user),
  ]
}

async function skillAt(at: string, ownProject: boolean): Promise<Found | undefined> {
  const path = join(at, "SKILL.md"), raw = await readSmall(path)
  if (raw === undefined) return undefined
  const { name = basename(at), description = "" } = skillFrontmatter(raw)
  return name.length + description.length > MAX_TEXT ? undefined : { name, description, ownProject, path }
}

async function findSkills(dir: string): Promise<Map<string, Found>> {
  const found = new Map<string, Found>(), read = new Set<string>()
  for (const [folder, ownProject] of await folders(dir)) {
    const real = await realpath(folder).catch(() => undefined)
    if (!real || read.has(real)) continue
    read.add(real)
    const names = (await readdir(folder).catch(() => [])).sort().slice(0, MAX_ENTRIES), places = [folder, ...names.map((name) => join(folder, name))]
    for (let i = 0; i < places.length; i += READS_AT_ONCE) {
      const skills = await Promise.all(places.slice(i, i + READS_AT_ONCE).map((at) => skillAt(at, ownProject)))
      for (const skill of skills) if (skill && !found.has(skill.name)) found.set(skill.name, skill)
    }
  }
  return found
}

const placed = (commands: readonly Pick<Skill, "name" | "description" | "argumentHint">[], found: ReadonlyMap<string, Found>): Skill[] =>
  commands.map(({ name, description, argumentHint }): Skill => {
    const at = found.get(name), hint = argumentHint ? { argumentHint } : {}
    return at ? { name, description, ...hint, path: at.path, ownProject: at.ownProject, group: at.ownProject ? "Project" : "User" } : { name, description, ...hint, builtin: true, ownProject: false, group: BUILT_IN }
  }).sort((a, b) => GROUPS.indexOf(a.group) - GROUPS.indexOf(b.group))

// agy names its commands and skills only to a running session, in one list. Comet keeps each folder's last list, and saves what holds in every project.
export class CommandCache {
  private readonly folders = new Map<string, readonly Skill[]>()
  constructor(private readonly path: () => string) {}

  async learn(dir: string, commands: readonly AvailableCommand[]) {
    const names = new Set<string>()
    const listed = commands.flatMap((c): Skill[] => {
      const name = c.name.trim(), hint = c.input?.hint.trim()
      return !name || names.has(name) ? [] : (names.add(name), [{ name, description: c.description.trim(), ...(hint ? { argumentHint: hint } : {}), builtin: true, ownProject: false, group: BUILT_IN }])
    })
    this.folders.set(dir, listed)
    const skills = placed(listed, await findSkills(dir))
    if (this.folders.get(dir) !== listed) return
    this.folders.set(dir, skills)
    await writeJsonFileAsync(this.path(), skills.filter((s) => !s.ownProject))
  }

  async of(dir: string): Promise<Skill[]> {
    const found = await findSkills(dir), learned = this.folders.get(dir)
    const known = (learned ?? readJsonFile<Skill[]>(this.path()) ?? []).filter((s) => !s.path || found.has(s.name))
    const unnamed = learned ? [] : [...found.values()].filter((s) => s.ownProject && !known.some((k) => k.name === s.name))
    return placed([...known, ...unnamed], found)
  }
}
