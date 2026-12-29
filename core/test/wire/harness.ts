import type { CoreReady } from "@comet/protocol"
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { randomBytes } from "node:crypto"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { ReferenceWireClient } from "./client"
import { CORE_COMMAND, NO_PUSH, NO_RELEASES } from "./core-command"

const FAKE_CODEX_SCRIPT = resolve(import.meta.dir, "fakes", "codex.ts")
const FAKE_AGY_SCRIPT = resolve(import.meta.dir, "fakes", "antigravity.ts")

const STOP_GRACE_MS = 2000

interface ChildHandle {
  readonly socket: string
  readonly pid: number
  readonly exited: Promise<number>
  readonly stderr: () => string
  stop(): Promise<void>
}

function cleanBaseEnv(): Record<string, string | undefined> {
  const out: Record<string, string | undefined> = {}
  for (const [k, v] of Object.entries(process.env)) {
    if (k.startsWith("COMET_") || k === "CLAUDECODE" || k.startsWith("CLAUDE_CODE_")) continue
    out[k] = v
  }
  return out
}

function writeShim(dir: string, name: string, scriptPath: string): string {
  const shim = join(dir, name)
  writeFileSync(shim, `#!/bin/sh\nexec "${process.execPath}" "${scriptPath}" "$@"\n`)
  chmodSync(shim, 0o755)
  return shim
}

async function spawnCore(env: Record<string, string | undefined>): Promise<ChildHandle> {
  const child = Bun.spawn([...CORE_COMMAND], {
    env,
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  })
  let stderrText = ""
  void new Response(child.stderr)
    .text()
    .then((text) => (stderrText = text))
    .catch(() => undefined)

  const reader = child.stdout.getReader()
  const decoder = new TextDecoder()
  let line = ""
  const deadline = Date.now() + 8000
  while (!line.includes("\n")) {
    if (Date.now() > deadline) {
      child.kill()
      throw new Error(`Timed out waiting for core ready line (stderr: ${stderrText})`)
    }
    const { done, value } = await reader.read()
    if (done) {
      throw new Error(`Core exited before printing ready line (stderr: ${stderrText})`)
    }
    line += decoder.decode(value, { stream: true })
  }
  void reader.cancel().catch(() => undefined)
  const ready = JSON.parse(line.split("\n")[0]!) as CoreReady
  let stopped = false

  return {
    socket: ready.socket,
    pid: ready.pid,
    exited: child.exited,
    stderr: () => stderrText,
    // A standalone core outlives its stdin, so only a signal stops it.
    async stop() {
      if (stopped) return
      stopped = true
      if (child.exitCode !== null || child.signalCode !== null) return
      child.kill("SIGTERM")
      const exited = await Promise.race([
        child.exited.then(() => true),
        Bun.sleep(STOP_GRACE_MS).then(() => false),
      ])
      if (!exited) {
        child.kill("SIGKILL")
        await child.exited.catch(() => undefined)
      }
    },
  }
}

export interface WireTestWorld {
  readonly home: string
  readonly cometHome: string
  readonly repoDir: string
  readonly socket: string
  readonly pid: number
  /** Settles with the exit code once the current core process ends. */
  readonly exited: Promise<number>
  connect(hello?: Parameters<typeof ReferenceWireClient.connect>[1]): Promise<ReferenceWireClient>
  restart(): Promise<void>
  writeRepoFile(relPath: string, content: string): void
  readRepoFile(relPath: string): string
  git(...args: string[]): string
  stop(): Promise<void>
}

export async function startWireWorld(
  initialFiles: Record<string, string> = { "README.md": "# Comet\n" },
  options: { readonly extraEnv?: Record<string, string> } = {},
): Promise<WireTestWorld> {
  const root = mkdtempSync(join(tmpdir(), "comet-wire-"))
  const home = join(root, "home")
  const cometHome = join(root, "comet")
  const binDir = join(root, "bin")
  const repoDir = join(root, "repo")
  mkdirSync(home, { recursive: true })
  mkdirSync(cometHome, { recursive: true })
  mkdirSync(binDir, { recursive: true })
  mkdirSync(repoDir, { recursive: true })

  const git = (...args: string[]) => {
    const out = Bun.spawnSync(["git", ...args], { cwd: repoDir, stdout: "pipe", stderr: "pipe" })
    if (out.exitCode !== 0) {
      throw new Error(`git ${args.join(" ")} failed: ${new TextDecoder().decode(out.stderr)}`)
    }
    return new TextDecoder().decode(out.stdout).trim()
  }

  git("init", "-q", "-b", "main")
  git("config", "user.email", "comet@example.com")
  git("config", "user.name", "Comet")
  const writeRepoFile = (relPath: string, content: string) => {
    const full = join(repoDir, relPath)
    mkdirSync(dirname(full), { recursive: true })
    writeFileSync(full, content)
  }
  for (const [relPath, content] of Object.entries(initialFiles)) writeRepoFile(relPath, content)
  git("add", ".")
  git("commit", "-q", "-m", "init")

  // macOS caps a socket path at 103 bytes, and the system temp folder alone can take half of that.
  const socketRoot = `/tmp/cw-${randomBytes(4).toString("hex")}`
  const socketPath = join(socketRoot, "run", "core.sock")
  const codexShim = writeShim(binDir, "codex", FAKE_CODEX_SCRIPT)
  const agyShim = writeShim(binDir, "agy", FAKE_AGY_SCRIPT)
  const env: Record<string, string | undefined> = {
    ...cleanBaseEnv(),
    HOME: home,
    COMET_HOME: cometHome,
    COMET_CODEX: codexShim,
    COMET_ANTIGRAVITY: agyShim,
    COMET_CLAUDE: join(binDir, "missing-claude"),
    COMET_SOCKET: socketPath,
    COMET_RELEASE_URL: NO_RELEASES,
    COMET_PUSH_URL: NO_PUSH,
    SHELL: "/bin/sh",
    ...options.extraEnv,
  }

  let core = await spawnCore(env)
  const clients = new Set<ReferenceWireClient>()

  return {
    home,
    cometHome,
    repoDir,
    get socket() {
      return core.socket
    },
    get pid() {
      return core.pid
    },
    get exited() {
      return core.exited
    },
    async connect(hello) {
      const client = await ReferenceWireClient.connect(core.socket, hello)
      clients.add(client)
      return client
    },
    async restart() {
      for (const client of clients) client.close()
      clients.clear()
      await core.stop()
      core = await spawnCore(env)
    },
    writeRepoFile,
    readRepoFile: (relPath) => readFileSync(join(repoDir, relPath), "utf8"),
    git,
    async stop() {
      for (const client of clients) client.close()
      clients.clear()
      await core.stop()
      rmSync(root, { recursive: true, force: true })
      rmSync(socketRoot, { recursive: true, force: true })
    },
  }
}
