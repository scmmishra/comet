import type { AgentId, Skill } from "@comet/protocol"
import { existsSync, watch, type FSWatcher } from "node:fs"
import { readdir, readFile, realpath, stat } from "node:fs/promises"
import { homedir } from "node:os"
import { basename, dirname, join } from "node:path"
import { cometHome } from "../../platform/data-files"
import { parseSkillFile } from "./frontmatter"

const DEFAULT_CACHE_TTL_MS = 5_000
const MAX_SCAN_DEPTH = 4
const SKIP_DIRS = new Set([".git", "node_modules"])

const PROJECT_GROUP = "Project"
const USER_GROUP = "User"

export interface LoadedSkill {
  readonly skill: Skill
  readonly body: string
  readonly dir: string
}

export interface SkillsRegistryOptions {
  readonly discoverLegacy?: boolean
  readonly extraUserDirs?: readonly string[]
  readonly cacheTtlMs?: number
}

interface CacheEntry {
  readonly expiresAt: number
  readonly loaded: readonly LoadedSkill[]
}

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

  async list(dir: string): Promise<Skill[]> {
    const loaded = await this.loadAll(dir)
    return loaded.map((entry) => entry.skill)
  }

  async listByAgent(
    dir: string,
    agents: readonly AgentId[],
    builtins: Readonly<Partial<Record<AgentId, readonly Skill[]>>> = {},
  ): Promise<Partial<Record<AgentId, Skill[]>>> {
    const skills = await this.list(dir)
    return Object.fromEntries(agents.map((agent) => [agent, [...(builtins[agent] ?? []), ...skills]]))
  }

  async find(dir: string, name: string): Promise<LoadedSkill | undefined> {
    const needle = name.trim()
    if (!needle) return undefined
    const loaded = await this.loadAll(dir)
    const exact = loaded.find((entry) => entry.skill.name === needle)
    if (exact) return exact
    const lower = needle.toLowerCase()
    return loaded.find((entry) => entry.skill.name.toLowerCase() === lower)
  }

  async catalog(dir: string): Promise<string> {
    const skills = await this.list(dir)
    const formatted = formatCatalog(skills)
    if (!this.closed) this.catalogs.set(dir, formatted)
    return formatted
  }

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
        }
        if (this.watcher === watcher) this.watcher = undefined
      })
      this.watcher = watcher
    } catch {
    }
  }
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
