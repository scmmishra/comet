import type { CommandSource } from "@comet/protocol"
import { spawn } from "node:child_process"
import { existsSync, readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { loginShell } from "../../platform/shell"

const MISE_TIMEOUT_MS = 5_000

const LOCKFILES: readonly [file: string, manager: string][] = [
  ["bun.lock", "bun"],
  ["bun.lockb", "bun"],
  ["pnpm-lock.yaml", "pnpm"],
  ["yarn.lock", "yarn"],
]

type Found = CommandSource["commands"][number]

export async function discoverCommands(dir: string, saved: ReadonlySet<string>): Promise<CommandSource[]> {
  const sources: CommandSource[] = [...procfiles(dir), { name: "mise", commands: await miseTasks(dir) }, { name: "package.json", commands: packageScripts(dir) }]
  return sources.map((source) => ({ ...source, commands: source.commands.filter((command) => !saved.has(command.command)) })).filter((source) => source.commands.length > 0)
}

function procfiles(dir: string): CommandSource[] {
  let files: string[]
  try {
    files = readdirSync(dir).filter((file) => file === "Procfile" || file.startsWith("Procfile.")).sort()
  } catch {
    return []
  }
  return files.flatMap((file) => {
    const commands = parseProcfile(read(join(dir, file)) ?? "")
    return commands.length ? [{ name: file, commands }] : []
  })
}

export function parseProcfile(text: string): Found[] {
  return text.split("\n").flatMap((line) => {
    const match = /^([A-Za-z0-9_-]+):\s*(.+)$/.exec(line.trim())
    return match ? [{ name: match[1]!, command: match[2]!.trim() }] : []
  })
}

function packageScripts(dir: string): Found[] {
  const text = read(join(dir, "package.json"))
  if (!text) return []
  let scripts: unknown
  try {
    scripts = (JSON.parse(text) as { scripts?: unknown }).scripts
  } catch {
    return []
  }
  if (typeof scripts !== "object" || scripts === null) return []
  const manager = LOCKFILES.find(([file]) => existsSync(join(dir, file)))?.[1] ?? "npm"
  return Object.keys(scripts).map((name) => ({ name, command: `${manager} run ${quote(name)}` }))
}

// A broken mise setup must not leave the import menu waiting.
function miseTasks(dir: string): Promise<Found[]> {
  return new Promise((resolve) => {
    const [shell, ...args] = loginShell("mise tasks ls --json --local")
    const child = spawn(shell!, args, { cwd: dir, stdio: ["ignore", "pipe", "ignore"] })
    let output = ""
    const timer = setTimeout(() => child.kill("SIGKILL"), MISE_TIMEOUT_MS)
    timer.unref()
    const done = (found: Found[]) => {
      clearTimeout(timer)
      resolve(found)
    }
    child.stdout.on("data", (chunk) => (output += chunk))
    child.on("error", () => done([]))
    child.on("close", () => done(parseMiseTasks(output)))
  })
}

export function parseMiseTasks(json: string): Found[] {
  let tasks: unknown
  try {
    tasks = JSON.parse(json)
  } catch {
    return []
  }
  if (!Array.isArray(tasks)) return []
  return tasks
    .filter((task): task is { name: string } => typeof task?.name === "string" && task.name && !task.name.startsWith("-") && task.hide !== true)
    .map((task) => ({ name: task.name, command: `mise run ${quote(task.name)}` }))
}

function quote(value: string) {
  return /^[\w.:/-]+$/.test(value) ? value : `'${value.replaceAll("'", `'\\''`)}'`
}

function read(path: string) {
  try {
    return readFileSync(path, "utf8")
  } catch {
    return undefined
  }
}
