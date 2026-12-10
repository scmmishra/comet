import { statSync } from "node:fs"
import { join } from "node:path"
import { cometHome, readJsonFile, writeJsonFile } from "./data-files"
import { spawn } from "./environment"
import { userShell } from "./shell"

// A Comet started inside Claude Code inherits its CLAUDE_* session markers, and Claude Code then stops saving transcripts of sessions Comet starts.
const isAgentSessionMarker = (name: string) => name.startsWith("CLAUDE_CODE_") || ["CLAUDECODE", "CLAUDE_PID", "CLAUDE_EFFORT", "CLAUDE_PLUGIN_DATA"].includes(name)
const NAMES = ["PATH", "SSH_AUTH_SOCK", "LANG", "LC_ALL", "LC_CTYPE", "NODE_EXTRA_CA_CERTS", "SSL_CERT_FILE", "SSL_CERT_DIR"] as const
type Captured = Partial<Record<(typeof NAMES)[number], string>>

const START = "__COMET_ENV_START__"
const END = "__COMET_ENV_END__"
const CAPTURE = `printf '%s' ${START}; /usr/bin/env -0; printf '%s' ${END}`
const cachePath = () => join(cometHome(), "shell-environment.json")

// Comet opened from the Dock starts with launchd's PATH, which lacks the user's tools.
export function takeLoginEnvironment(interactiveTimeoutMs = 5_000, deferRefreshMs = 0): { ready: Promise<void>; refreshed: Promise<void> } {
  for (const name of Object.keys(process.env)) if (isAgentSessionMarker(name)) delete process.env[name]
  const inherited = { ...process.env }
  const shell = userShell()
  const key = JSON.stringify([shell, process.env.HOME ?? "", process.env.ZDOTDIR ?? ""])
  const cached = readCache(key)
  if (cached) apply(inherited, cached)
  const refresh = () =>
    readEnvironment(shell, interactiveTimeoutMs, inherited.PATH)
      .then(({ environment, fromShell }) => {
        if (fromShell || !cached) apply(inherited, environment)
        if (fromShell) writeJsonFile(cachePath(), { key, environment })
      })
      .catch(() => {})
  const refreshed =
    cached && deferRefreshMs > 0
      ? new Promise<void>((resolve) => { setTimeout(() => void refresh().finally(resolve), deferRefreshMs).unref() })
      : refresh()
  return { ready: cached ? Promise.resolve() : refreshed, refreshed }
}

// Recent macOS gives no launchd PATH, so common tool folders go after the inherited PATH.
async function readEnvironment(shell: string, interactiveTimeoutMs: number, inheritedPath: string | undefined): Promise<{ environment: Captured; fromShell: boolean }> {
  for (const [flags, timeout] of [["-ilc", interactiveTimeoutMs], ["-lc", 2_000]] as const) {
    const output = await read([shell, flags, CAPTURE], timeout, END)
    const environment = output === undefined ? {} : parse(output)
    if (environment.PATH) return { environment, fromShell: true }
  }
  const launchd = (await read(["/bin/launchctl", "getenv", "PATH"], 1_000))?.trim()
  const home = process.env.HOME
  const folders = ["/opt/homebrew/bin", "/usr/local/bin", ...(home ? [join(home, ".local", "bin")] : [])].filter((p) => statSync(p, { throwIfNoEntry: false })?.isDirectory())
  const path = joinPaths(launchd, inheritedPath, ...folders)
  return { environment: path ? { PATH: path } : {}, fromShell: false }
}

// Reading stops at `end`: a program .zshrc starts in the background can hold the output open after the shell exits.
async function read(command: string[], timeout: number, end?: string): Promise<string | undefined> {
  let child
  try { child = spawn(command, { stdin: "ignore", stdout: "pipe", stderr: "ignore", detached: true }) } catch { return undefined }
  const reader = child.stdout.getReader()
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    try { process.kill(-child.pid, "SIGKILL") } catch {}
    void reader.cancel()
  }, timeout)
  const decoder = new TextDecoder()
  let text = ""
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) return timedOut || end ? undefined : text
      text += decoder.decode(value, { stream: true })
      if (end && text.includes(end)) return text
    }
  } catch {
    return undefined
  } finally {
    clearTimeout(timer)
    void reader.cancel()
  }
}

function parse(output: string): Captured {
  const from = output.indexOf(START), to = output.lastIndexOf(END)
  if (from < 0 || to < from) return {}
  const environment: Captured = {}
  for (const entry of output.slice(from + START.length, to).split("\0")) {
    const at = entry.indexOf("="), name = entry.slice(0, at) as (typeof NAMES)[number]
    if (at > 0 && NAMES.includes(name)) environment[name] = entry.slice(at + 1)
  }
  return environment
}

function apply(inherited: Record<string, string | undefined>, environment: Captured) {
  for (const name of NAMES) {
    const value = name === "PATH" ? joinPaths(environment.PATH, inherited.PATH) : environment[name] || inherited[name]
    if (value) process.env[name] = value
    else delete process.env[name]
  }
}

const joinPaths = (...paths: (string | undefined)[]) => [...new Set(paths.flatMap((p) => p?.split(":") ?? []).filter(Boolean))].join(":")

function readCache(key: string): Captured | undefined {
  const cache = readJsonFile<{ key?: unknown; environment?: Record<string, unknown> }>(cachePath())
  if (cache?.key !== key || !cache.environment) return undefined
  const environment: Captured = {}
  for (const name of NAMES) if (typeof cache.environment[name] === "string") environment[name] = cache.environment[name]
  return environment.PATH ? environment : undefined
}
