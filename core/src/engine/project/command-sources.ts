import type { CommandSource } from "@comet/protocol"
import { existsSync, readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { parseJson, readJsonFile } from "../../platform/data-files"
import { execOutput } from "../../platform/environment"
import { loginShell } from "../../platform/shell"
import { isRecord } from "../../platform/text"

const LOCKFILES = [["bun.lock", "bun"], ["bun.lockb", "bun"], ["pnpm-lock.yaml", "pnpm"], ["yarn.lock", "yarn"]] as const
type Found = CommandSource["commands"][number]
const quote = (v: string) => (/^[\w.:/-]+$/.test(v) ? v : `'${v.replaceAll("'", `'\\''`)}'`)

export async function discoverCommands(dir: string, saved: ReadonlySet<string>): Promise<CommandSource[]> {
  // A broken mise setup must not leave the import menu waiting.
  const mise = await execOutput(loginShell("mise tasks ls --json --local"), { cwd: dir, timeout: 5_000 }).then((r) => parseMiseTasks(r.stdout), () => [])
  const sources: CommandSource[] = [...procfiles(dir), { name: "mise", commands: mise }, { name: "package.json", commands: packageScripts(dir) }]
  return sources.map((s) => ({ ...s, commands: s.commands.filter((c) => !saved.has(c.command)) })).filter((s) => s.commands.length > 0)
}

function procfiles(dir: string): CommandSource[] {
  let files: string[]
  try { files = readdirSync(dir).filter((f) => f === "Procfile" || f.startsWith("Procfile.")).sort() } catch { return [] }
  return files.flatMap((file) => {
    try { const commands = parseProcfile(readFileSync(join(dir, file), "utf8")); return commands.length ? [{ name: file, commands }] : [] } catch { return [] }
  })
}

export const parseProcfile = (text: string): Found[] =>
  text.split("\n").flatMap((line) => { const m = /^([A-Za-z0-9_-]+):\s*(.+)$/.exec(line.trim()); return m ? [{ name: m[1]!, command: m[2]!.trim() }] : [] })

function packageScripts(dir: string): Found[] {
  const scripts = readJsonFile<{ scripts?: unknown }>(join(dir, "package.json"))?.scripts
  if (!isRecord(scripts)) return []
  const manager = LOCKFILES.find(([file]) => existsSync(join(dir, file)))?.[1] ?? "npm"
  return Object.keys(scripts).map((name) => ({ name, command: `${manager} run ${quote(name)}` }))
}

export function parseMiseTasks(json: string): Found[] {
  const tasks = parseJson(json)
  return Array.isArray(tasks)
    ? tasks.filter((t): t is { name: string } => typeof t?.name === "string" && !!t.name && !t.name.startsWith("-") && t.hide !== true).map((t) => ({ name: t.name, command: `mise run ${quote(t.name)}` }))
    : []
}
