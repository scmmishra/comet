import type { Skill } from "@comet/protocol"
import { readdir, readFile, realpath, stat } from "node:fs/promises"
import { homedir } from "node:os"
import { basename, dirname, isAbsolute, join, resolve } from "node:path"
import { checkoutRoot } from "../../platform/checkouts"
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

// A `skills.json` names more folders, and other files like itself. These rules and the order in `folders` are what agy 1.6.4 did.
// In a repo's, a path starts at the folder that holds `.agents`, or at the file if it starts with `..`, and agy takes nothing outside the repo.
// In the user's, a path starts at the file, but agy finds another list only by its full path.
async function configured(file: string, repo?: { readonly root: string; readonly at: string }, seen = new Set<string>()): Promise<string[]> {
  if (seen.has(file) || seen.size === MAX_NAMED) return []
  seen.add(file)
  const config = parseJson<{ inherits?: unknown; entries?: unknown }>(await readSmall(file))
  const paths = (list: unknown) => (Array.isArray(list) ? list : []).flatMap((entry) => {
    const named = stringField(entry, "path")?.replace(/^~(?=\/|$)/, homedir()), path = named && resolve(repo && !named.startsWith("..") ? repo.at : dirname(file), named)
    return path && (repo ? path.startsWith(`${repo.root}/`) : isAbsolute(named) || list === config?.entries) ? [path] : []
  })
  const inherited: string[] = [], entries = paths(config?.entries)
  for (const path of paths(config?.inherits)) inherited.push(...(await configured(path, repo, seen)))
  return [...new Set(repo ? [...entries, ...inherited] : [...inherited, ...entries])].slice(0, MAX_NAMED)
}

// Where agy looks, in its order: the first skill of a name counts. It goes from the repo's root down to the session's folder.
// Its runs disagreed on one case: whether a list at the root goes before the folders below the root.
// Its bundled skills are its own commands, so their folder is not here.
async function folders(dir: string, root: string): Promise<Folder[]> {
  const home = geminiHome(), own = (path: string): Folder => [path, true], user = (path: string): Folder => [path, false], repo: Folder[] = []
  for (let at = dir; ; at = dirname(at)) {
    const named = await Promise.all([".agents", "_agents", ".agent", "_agent"].map((name) => configured(join(at, name, "skills.json"), { root, at })))
    repo.unshift(...[".agent", ".agents", "_agent", "_agents"].map((name) => own(join(at, name, "skills"))), ...named.flat().map(own))
    if (at === root) break
  }
  return [
    ...repo, user(join(home, APP_DATA, "skills")), user(join(home, "config", "skills")), ...(await configured(join(home, "config", "skills.json"))).map(user),
  ]
}

async function skillAt(at: string, repo: string | undefined): Promise<Found | undefined> {
  const path = join(at, "SKILL.md"), raw = await readSmall(path)
  // agy follows no link out of the repo.
  if (raw === undefined || (repo !== undefined && !(await realpath(path).catch(() => "")).startsWith(`${repo}/`))) return undefined
  const header = skillFrontmatter(raw), { name = basename(at), description = "" } = header, ownProject = repo !== undefined
  if (header.name === undefined && header.description === undefined) return undefined
  return name.length + description.length > MAX_TEXT ? undefined : { name, description, ownProject, path }
}

/** `found` has the skill agy takes of each name, and `users` the one it takes where the project has none of that name. */
async function findSkills(dir: string): Promise<{ readonly found: ReadonlyMap<string, Found>; readonly users: ReadonlyMap<string, Found> }> {
  const found = new Map<string, Found>(), users = new Map<string, Found>(), read = new Set<string>(), at = resolve(dir), root = checkoutRoot(at) ?? at, repo = await realpath(root).catch(() => root)
  for (const [folder, ownProject] of await folders(at, root)) {
    // A project may link to the user's folder, whose skills count only from there.
    const real = await realpath(folder).catch(() => undefined), key = `${ownProject}:${real}`
    if (!real || read.has(key)) continue
    read.add(key)
    const names = (await readdir(folder).catch(() => [])).sort().slice(0, MAX_ENTRIES), places = [folder, ...names.map((name) => join(folder, name))]
    for (let i = 0; i < places.length; i += READS_AT_ONCE) {
      const skills = await Promise.all(places.slice(i, i + READS_AT_ONCE).map((at) => skillAt(at, ownProject ? repo : undefined)))
      for (const skill of skills) if (skill) for (const list of ownProject ? [found] : [found, users]) if (!list.has(skill.name)) list.set(skill.name, skill)
    }
  }
  return { found, users }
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
    const { found, users } = await findSkills(dir), skills = placed(listed, found)
    if (this.folders.get(dir) !== listed) return
    this.folders.set(dir, skills)
    // A name the project takes for itself is still the user's skill in every other project.
    const shared = listed.flatMap((s) => (found.get(s.name)?.ownProject ? (users.get(s.name) ?? []) : s))
    await writeJsonFileAsync(this.path(), placed(shared, users))
  }

  async of(dir: string): Promise<Skill[]> {
    const { found } = await findSkills(dir), learned = this.folders.get(dir)
    const own = learned ? [] : [...found.values()].filter((s) => s.ownProject)
    const known = (learned ?? readJsonFile<Skill[]>(this.path()) ?? []).filter((s) => (!s.path || found.has(s.name)) && !own.some((o) => o.name === s.name))
    return placed([...known, ...own], found)
  }
}
