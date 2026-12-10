import type { AgentId, Skill } from "@comet/protocol"
import { existsSync, watch, type FSWatcher } from "node:fs"
import { readdir, readFile, realpath, stat } from "node:fs/promises"
import { homedir } from "node:os"
import { basename, dirname, join } from "node:path"
import { cometHome } from "../../platform/data-files"

const DEFAULT_CACHE_TTL_MS = 5_000
const MAX_SCAN_DEPTH = 4
const SKIP_DIRS = new Set([".git", "node_modules"])

const PROJECT_GROUP = "Project"
const USER_GROUP = "User"

/** Control slash commands that harnesses still execute natively inside a session. */
const BUILTIN_COMMANDS: Partial<Record<AgentId, readonly Skill[]>> = {
  claude: [
    { name: "compact", description: "Compact the conversation context", builtin: true, ownProject: false, group: "Claude Code" },
    { name: "rename", description: "Rename this conversation", argumentHint: "<name>", builtin: true, ownProject: false, group: "Claude Code" },
  ],
  antigravity: [
    { name: "compact", description: "Compact the conversation context", builtin: true, ownProject: false, group: "Antigravity" },
  ],
  codex: [],
}

export interface LoadedSkill {
  readonly skill: Skill
  readonly body: string
  readonly dir: string
}

export interface SkillsRegistryOptions {
  /** Whether to scan `~/.agents/skills`, `~/.claude/skills`, and `~/.gemini/skills`. Defaults to true outside `COMET_HOME` test sandboxes. */
  readonly discoverLegacy?: boolean
  /** Additional user-scope skill directories (useful for tests or custom user locations). */
  readonly extraUserDirs?: readonly string[]
  readonly cacheTtlMs?: number
}

interface CacheEntry {
  readonly expiresAt: number
  readonly loaded: readonly LoadedSkill[]
}

/**
 * Discovers `SKILL.md` files once across Comet, project, and legacy agent skill directories,
 * caches parsed metadata in memory, and serves all agents from one registry.
 */
export class SkillsRegistry {
  private readonly discoverLegacy: boolean
  private readonly extraUserDirs: readonly string[]
  private readonly cacheTtlMs: number
  private readonly cache = new Map<string, CacheEntry>()
  private readonly catalogs = new Map<string, string>()
  private readonly inflight = new Map<string, Promise<readonly LoadedSkill[]>>()
  private watcher: FSWatcher | undefined
  private generation = 0
  private closed = false

  constructor(options: SkillsRegistryOptions = {}) {
    this.discoverLegacy = options.discoverLegacy ?? !process.env.COMET_HOME
    this.extraUserDirs = options.extraUserDirs ?? []
    this.cacheTtlMs = options.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS
    this.watchUserSkills()
  }

  /** Lists all skills visible in `dir`, ordered Project first, then User, alphabetical by name. */
  async list(dir: string): Promise<Skill[]> {
    const loaded = await this.loadAll(dir)
    return loaded.map((entry) => entry.skill)
  }

  /**
   * Scans `dir` once and maps the unified skills list across each requested agent,
   * prepending static harness control builtins where the harness handles them on `/`.
   */
  async listByAgent(dir: string, agents: readonly AgentId[]): Promise<Partial<Record<AgentId, Skill[]>>> {
    const skills = await this.list(dir)
    return Object.fromEntries(agents.map((agent) => [agent, [...(BUILTIN_COMMANDS[agent] ?? []), ...skills]]))
  }

  /** Finds a skill by exact name first, then case-insensitive fallback. */
  async find(dir: string, name: string): Promise<LoadedSkill | undefined> {
    const needle = name.trim()
    if (!needle) return undefined
    const loaded = await this.loadAll(dir)
    const exact = loaded.find((entry) => entry.skill.name === needle)
    if (exact) return exact
    const lower = needle.toLowerCase()
    return loaded.find((entry) => entry.skill.name.toLowerCase() === lower)
  }

  /** Compact `<available_skills>` index for session instructions; empty string when none exist. */
  async catalog(dir: string): Promise<string> {
    const skills = await this.list(dir)
    const formatted = formatCatalog(skills)
    if (!this.closed) this.catalogs.set(dir, formatted)
    return formatted
  }

  /** Last computed `<available_skills>` catalog for `dir`, read synchronously. */
  cachedCatalog(dir: string): string {
    return this.catalogs.get(dir) ?? ""
  }

  invalidate(dir?: string) {
    this.generation += 1
    if (dir !== undefined) {
      this.cache.delete(dir)
      this.catalogs.delete(dir)
      this.inflight.delete(dir)
      return
    }
    this.cache.clear()
    this.catalogs.clear()
    this.inflight.clear()
  }

  close() {
    this.closed = true
    this.invalidate()
    try {
      this.watcher?.close()
    } catch {
      // Watcher may already be closed.
    }
    this.watcher = undefined
  }

  private async loadAll(dir: string): Promise<readonly LoadedSkill[]> {
    const now = Date.now()
    const cached = this.cache.get(dir)
    if (cached && cached.expiresAt > now) return cached.loaded
    const pending = this.inflight.get(dir)
    if (pending) return pending

    const gen = this.generation
    const promise = this.scan(dir).then(
      (loaded) => {
        if (this.inflight.get(dir) === promise) this.inflight.delete(dir)
        if (!this.closed && this.generation === gen) {
          this.cache.set(dir, { expiresAt: Date.now() + this.cacheTtlMs, loaded })
          this.catalogs.set(dir, formatCatalog(loaded.map((entry) => entry.skill)))
        }
        return loaded
      },
      (error) => {
        if (this.inflight.get(dir) === promise) this.inflight.delete(dir)
        throw error
      },
    )
    this.inflight.set(dir, promise)
    return promise
  }

  private async scan(dir: string): Promise<LoadedSkill[]> {
    const projectDirs = [
      join(dir, ".comet", "skills"),
      join(dir, ".claude", "skills"),
      join(dir, ".agents", "skills"),
      join(dir, ".gemini", "skills"),
    ]
    const home = homedir()
    const userDirs = [
      join(cometHome(), "skills"),
      ...this.extraUserDirs,
      ...(this.discoverLegacy
        ? [join(home, ".agents", "skills"), join(home, ".claude", "skills"), join(home, ".gemini", "skills")]
        : []),
    ]

    const sources: readonly { readonly root: string; readonly ownProject: boolean; readonly group: string }[] = [
      ...projectDirs.map((root) => ({ root, ownProject: true, group: PROJECT_GROUP })),
      ...userDirs.map((root) => ({ root, ownProject: false, group: USER_GROUP })),
    ]

    const perSource = await Promise.all(
      sources.map(async (source) => {
        const files = await collectSkillFiles(source.root)
        const parsed = await Promise.all(files.map((filePath) => readSkillFile(filePath, source.ownProject, source.group)))
        return parsed
      }),
    )

    const byName = new Map<string, LoadedSkill>()
    for (const list of perSource) {
      for (const parsed of list) {
        if (parsed && !byName.has(parsed.skill.name)) byName.set(parsed.skill.name, parsed)
      }
    }

    return [...byName.values()].sort(
      (a, b) =>
        Number(b.skill.ownProject) - Number(a.skill.ownProject) ||
        a.skill.group.localeCompare(b.skill.group) ||
        a.skill.name.localeCompare(b.skill.name),
    )
  }

  private watchUserSkills() {
    const userSkillsDir = join(cometHome(), "skills")
    if (!existsSync(userSkillsDir)) return
    try {
      const watcher = watch(userSkillsDir, { recursive: true }, () => this.invalidate())
      watcher.on("error", () => {
        try {
          watcher.close()
        } catch {
          // Ignore close errors after watcher failure.
        }
        if (this.watcher === watcher) this.watcher = undefined
      })
      this.watcher = watcher
    } catch {
      // Missing/unwatchable dir falls back cleanly to TTL caching.
    }
  }
}

export interface ParsedSkill {
  readonly name: string
  readonly description: string
  readonly argumentHint?: string
  readonly body: string
}

/** Parses an optional YAML frontmatter block and Markdown body from a `SKILL.md` file. */
export function parseSkillFile(raw: string, fallbackName: string): ParsedSkill {
  const clean = raw.startsWith("\uFEFF") ? raw.slice(1) : raw
  const openMatch = /^---\r?\n/.exec(clean)
  if (!openMatch) {
    return { name: fallbackName, description: "", body: clean.trim() }
  }

  const afterOpen = clean.slice(openMatch[0].length)
  const closeMatch = /\r?\n---(?:\r?\n|$)/.exec(afterOpen)
  // Handle an empty frontmatter block (`---\n---`).
  const emptyClose = afterOpen.startsWith("---") && (afterOpen.length === 3 || afterOpen[3] === "\n" || afterOpen[3] === "\r")
  if (!closeMatch && !emptyClose) {
    return { name: fallbackName, description: "", body: clean.trim() }
  }

  const frontmatter = emptyClose ? "" : afterOpen.slice(0, closeMatch!.index)
  const body = emptyClose ? afterOpen.replace(/^---(?:\r?\n)?/, "").trim() : afterOpen.slice(closeMatch!.index + closeMatch![0].length).trim()
  const fields = parseFrontmatter(frontmatter)

  const name = fields.get("name")?.trim() || fallbackName
  const description = fields.get("description")?.trim() ?? ""
  const argumentHint = (fields.get("argument-hint") ?? fields.get("argumentHint"))?.trim() || undefined

  return {
    name,
    description,
    ...(argumentHint ? { argumentHint } : {}),
    body,
  }
}

function parseFrontmatter(frontmatter: string): Map<string, string> {
  const fields = new Map<string, string>()
  const lines = frontmatter.split(/\r?\n/)
  let i = 0
  while (i < lines.length) {
    const line = lines[i]!
    if (!line.trim() || /^\s*#/.test(line)) {
      i++
      continue
    }
    const keyMatch = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(line)
    if (!keyMatch) {
      i++
      continue
    }
    const key = keyMatch[1]!
    const rest = keyMatch[2]!.trim()
    const blockMatch = /^([|>])([-+]?)$/.exec(rest)

    if (blockMatch) {
      const folded = blockMatch[1] === ">"
      const chomp = blockMatch[2]
      i++
      const collected: { indent: number; text: string }[] = []
      while (i < lines.length) {
        const next = lines[i]!
        if (!next.trim()) {
          collected.push({ indent: Infinity, text: "" })
          i++
          continue
        }
        const indent = /^(\s*)/.exec(next)![1]!.length
        if (indent === 0) break
        collected.push({ indent, text: next })
        i++
      }
      const minIndent = collected.reduce((min, item) => (item.text ? Math.min(min, item.indent) : min), Infinity)
      const unindented = collected.map((item) => (item.text ? item.text.slice(minIndent === Infinity ? 0 : minIndent) : ""))
      while (unindented.length && unindented.at(-1) === "" && chomp === "-") unindented.pop()
      fields.set(key, folded ? foldBlock(unindented) : unindented.join("\n").trim())
      continue
    }

    if (!rest) {
      i++
      const parts: string[] = []
      while (i < lines.length) {
        const next = lines[i]!
        if (!next.trim()) {
          i++
          continue
        }
        if (/^\S/.test(next)) break
        parts.push(next.trim())
        i++
      }
      fields.set(key, parts.join(" "))
      continue
    }

    fields.set(key, unquoteYaml(rest))
    i++
  }
  return fields
}

function foldBlock(lines: readonly string[]): string {
  const paragraphs: string[] = []
  let current: string[] = []
  for (const line of lines) {
    if (!line.trim()) {
      if (current.length) {
        paragraphs.push(current.join(" "))
        current = []
      }
    } else {
      current.push(line.trim())
    }
  }
  if (current.length) paragraphs.push(current.join(" "))
  return paragraphs.join("\n\n").trim()
}

function unquoteYaml(value: string): string {
  if (value.length >= 2 && value.startsWith("'") && value.endsWith("'")) {
    return value.slice(1, -1).replaceAll("''", "'")
  }
  if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
    return value
      .slice(1, -1)
      .replaceAll('\\"', '"')
      .replaceAll("\\n", "\n")
      .replaceAll("\\t", "\t")
      .replaceAll("\\\\", "\\")
  }
  return value
}

async function collectSkillFiles(root: string): Promise<string[]> {
  const visited = new Set<string>()

  const walk = async (dir: string, depth: number): Promise<string[]> => {
    if (depth > MAX_SCAN_DEPTH) return []
    let real: string
    try {
      real = await realpath(dir)
    } catch {
      return []
    }
    if (visited.has(real)) return []
    visited.add(real)

    let entries
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch {
      return []
    }
    entries.sort((a, b) => a.name.localeCompare(b.name))

    const childTasks = entries.map(async (entry): Promise<string[]> => {
      const fullPath = join(dir, entry.name)
      if (entry.name === "SKILL.md") {
        if (entry.isFile()) return [fullPath]
        if (entry.isSymbolicLink()) {
          const info = await stat(fullPath).catch(() => undefined)
          if (info?.isFile()) return [fullPath]
        }
        return []
      }
      if (SKIP_DIRS.has(entry.name)) return []
      if (entry.isDirectory()) return walk(fullPath, depth + 1)
      if (entry.isSymbolicLink()) {
        const info = await stat(fullPath).catch(() => undefined)
        if (info?.isDirectory()) return walk(fullPath, depth + 1)
      }
      return []
    })

    const nested = await Promise.all(childTasks)
    return nested.flat()
  }

  return walk(root, 0)
}

async function readSkillFile(filePath: string, ownProject: boolean, group: string): Promise<LoadedSkill | undefined> {
  try {
    const raw = await readFile(filePath, "utf8")
    const skillDir = dirname(filePath)
    const parsed = parseSkillFile(raw, basename(skillDir))
    return {
      skill: {
        name: parsed.name,
        description: parsed.description,
        ...(parsed.argumentHint ? { argumentHint: parsed.argumentHint } : {}),
        ownProject,
        group,
        path: filePath,
      },
      body: parsed.body,
      dir: skillDir,
    }
  } catch {
    return undefined
  }
}

function formatCatalog(skills: readonly Skill[]): string {
  if (!skills.length) return ""
  const lines = skills.map((skill) => {
    const desc = skill.description.replace(/\s+/g, " ").trim()
    return desc ? `- ${skill.name}: ${desc}` : `- ${skill.name}`
  })
  return `<available_skills>\n${lines.join("\n")}\n</available_skills>`
}
