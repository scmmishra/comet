import type { Skill } from "@comet/protocol"
import { existsSync, readFileSync } from "node:fs"
import { writeJsonFile } from "../../platform/data-files"
import type { AvailableCommand } from "./protocol"

const GROUP = "Antigravity"

// agy names its commands and skills only to a running session. Comet keeps each folder's last list, and the last
// list of any folder in a file, so a folder no session ran in still offers them before its first message.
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

// agy does not say which commands are skills, so each is listed as its own command.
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
