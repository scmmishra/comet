import type { Skill } from "@comet/protocol"
import { existsSync, readFileSync } from "node:fs"
import { writeJsonFile } from "../../data-files"
import type { AvailableCommand } from "../acp/protocol"

/** The group agy's commands show under in the `/` list. */
const GROUP = "Antigravity"

/**
 * The commands agy offers, as the `/` list shows them. agy tells them only to a session that runs, so Comet
 * keeps each folder's last list while it runs, and the last list of any folder in a file. A folder no session
 * ran in gets that list, so the `/` list has agy's commands before the first message.
 */
export class CommandCache {
  private readonly folders = new Map<string, Skill[]>()

  constructor(private readonly path: () => string) {}

  learn(dir: string, commands: readonly AvailableCommand[]) {
    const listed = skills(commands)
    this.folders.set(dir, listed)
    writeJsonFile(this.path(), listed)
  }

  of(dir: string): Skill[] {
    return this.folders.get(dir) ?? (existsSync(this.path()) ? (JSON.parse(readFileSync(this.path(), "utf8")) as Skill[]) : [])
  }
}

/** Each command once, by name, as T3 Code lists them. agy does not say which are skills, so each is its own command. */
function skills(commands: readonly AvailableCommand[]): Skill[] {
  const names = new Set<string>()
  return commands.flatMap((command) => {
    const name = command.name.trim()
    if (!name || names.has(name)) return []
    names.add(name)
    const hint = command.input?.hint.trim()
    return [{ name, description: command.description.trim(), ...(hint ? { argumentHint: hint } : {}), builtin: true, ownProject: false, group: GROUP }]
  })
}
