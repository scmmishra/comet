import { afterAll, spyOn } from "bun:test"
import type { AgentFeature, AgentId, ContextReading, QueuedMessage, ThreadEvent, ThreadItem } from "@comet/protocol"
import { DELEGATE_TOOLS } from "./delegate/tools"
import { OPEN_DIFF, OPEN_FILE } from "./desktop/view-pane"
import { ENGINE_TOOLS } from "./engine"
import type { Driver, DriverHost, DriverSession, Rewound, DriverSessionConfig } from "./engine/driver"
import { ToolRegistry } from "./engine/mcp/registry"
import type { Transport } from "./platform/json-rpc"
import type { Process } from "./platform/process"
import { SHOW } from "./visuals/show"
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs"
import * as files from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"

export const testToolPresenter = new ToolRegistry([...ENGINE_TOOLS, ...DELEGATE_TOOLS, SHOW, OPEN_FILE, OPEN_DIFF])

export async function until(check: () => boolean, ms = 4500) {
  const end = Date.now() + ms
  while (!check()) {
    if (Date.now() > end) throw new Error(`Waited ${ms} ms in vain for ${check}`)
    await Bun.sleep(5)
  }
}

const tempDirs: string[] = []
afterAll(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

let rewrites = 0
/**
 * Writes a file that a test writes again. The core tells a changed file by its times and size (`fileStamp`). A file
 * system's clock ticks every few milliseconds on Linux, and a test rewrites a file faster than that, often at the same
 * size. So each write gets a time of its own.
 */
export function rewriteFile(path: string, text: string) {
  writeFileSync(path, text)
  utimesSync(path, ++rewrites, rewrites)
}

export function tempFolder(prefix: string) {
  const dir = mkdtempSync(join(tmpdir(), `comet-${prefix}-`))
  tempDirs.push(dir)
  return dir
}

export function useTempHome() {
  process.env.COMET_HOME = tempFolder("home")
}

export function gitRepo(files: Record<string, string>) {
  const dir = tempFolder("repo")
  const git = (...args: string[]) => new TextDecoder().decode(Bun.spawnSync(["git", ...args], { cwd: dir, stdout: "pipe", stderr: "ignore" }).stdout).trim()
  git("init", "-q", "-b", "main")
  git("config", "user.email", "comet@example.com")
  git("config", "user.name", "Comet")
  const write = (path: string, text: string) => {
    mkdirSync(dirname(join(dir, path)), { recursive: true })
    writeFileSync(join(dir, path), text)
  }
  for (const [path, text] of Object.entries(files)) write(path, text)
  git("add", ".")
  git("commit", "-q", "-m", "init")
  return { dir, git, write }
}

export function repoWithWorktree() {
  const repo = gitRepo({ "app/a.ts": "one\n" })
  const worktree = join(tempFolder("worktree"), "side")
  repo.git("worktree", "add", "-q", "-b", "side", worktree)
  return { repo, worktree }
}

export function holdRemoval() {
  const held = Promise.withResolvers<void>(), started = Promise.withResolvers<void>(), { rename, rm } = files
  // A worktree that cannot be renamed is deleted in place, so a removal that fails has to fail at both.
  // Saving a JSON file ends with a rename of its `.tmp` file, which is no part of a removal.
  spyOn(files, "rename").mockImplementation(async (from, to) => { if (!String(from).endsWith(".tmp")) { started.resolve(); await held.promise } return rename(from, to) })
  spyOn(files, "rm").mockImplementation(async (...args) => { started.resolve(); await held.promise; return rm(...args) })
  return { started: started.promise, finish: held.resolve, fail: () => held.reject(new Error("no permission")) }
}

export function memoryTransport(write: (line: string) => void) {
  const queue: string[] = []
  let wake: (() => void) | undefined
  let closed = false
  const say = (message: object | string) => {
    queue.push(typeof message === "string" ? message : JSON.stringify(message))
    wake?.()
  }
  const hangUp = () => {
    closed = true
    wake?.()
  }
  const transport: Transport = {
    lines: (async function* () {
      while (true) {
        while (queue.length) yield queue.shift()!
        if (closed) return
        await new Promise<void>((resolve) => (wake = resolve))
      }
    })(),
    write,
    close: hangUp,
  }
  return { transport, say, hangUp }
}

export function fakeStdioProcess(onMessage: (message: { id?: number | string; method?: string; params?: Record<string, unknown> }, say: (msg: object) => void, close: () => void) => void) {
  const exited = Promise.withResolvers<number>()
  let closed = false
  const finish = () => {
    if (closed) return
    closed = true
    mem.hangUp()
    exited.resolve(0)
  }
  const mem = memoryTransport((line) => {
    const parsed = JSON.parse(line) as { id?: number | string; method?: string; params?: Record<string, unknown> }
    onMessage(parsed, mem.say, finish)
  })
  const proc: Process = {
    lines: mem.transport.lines,
    write: mem.transport.write,
    close: finish,
    stderr: () => "",
    onStderrLine: () => {},
    exited: exited.promise,
  }
  return { proc, say: mem.say, crash: () => { closed = true; mem.hangUp(); exited.resolve(1) } }
}

/** An MCP server with one tool, `ping`. While `holds` is true, a call gets no answer. While `slow` is true, a process says nothing until `wake`. */
export function fakeMcpServer() {
  const processes: { readonly cwd: string; readonly calls: unknown[]; live: boolean; ready: boolean; crash(): void; wake(): void }[] = []
  const server = {
    processes, holds: false, slow: false,
    launch: (cwd: string): Process => {
      const calls: unknown[] = [], early: (() => void)[] = []
      let asleep = server.slow
      const fake = fakeStdioProcess((msg, say) => {
        const answer = () => {
          if (msg.method === "initialize") say({ jsonrpc: "2.0", id: msg.id, result: { capabilities: {} } })
          else if (msg.method === "tools/list") say({ jsonrpc: "2.0", id: msg.id, result: { tools: [{ name: "ping" }] } })
          else if (msg.method === "tools/call") {
            calls.push(msg.params?.arguments)
            if (!server.holds) say({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: "pong" }] } })
          } else if (msg.method === "resources/list") {
            record.ready = true
            say({ jsonrpc: "2.0", id: msg.id, result: { resources: [] } })
          }
        }
        if (asleep) early.push(answer)
        else answer()
      })
      const record = { cwd, calls, live: true, ready: false, crash: fake.crash, wake: () => { asleep = false; for (const answer of early.splice(0)) answer() } }
      void fake.proc.exited.then(() => (record.live = false))
      processes.push(record)
      return fake.proc
    },
  }
  return server
}

type FakeCalls = string[]

export interface FakeAgentOptions {
  readonly mirrorBacked?: boolean
  readonly nativeRestoreFiles?: boolean
  readonly escapesMidPromptSlashCommands?: boolean
  readonly sessionOffset?: number
  readonly messageOffset?: number
}

export function fakeAgent(
  id: AgentId,
  features: readonly AgentFeature[] = [],
  threads: readonly { readonly id: string; readonly title: string; readonly updatedAt: number }[] = [],
  movesThreads = false,
  agentOptions: FakeAgentOptions = {},
) {
  const calls: FakeCalls = []
  const sessions: { readonly dir: string; readonly options: DriverSessionConfig; emit(event: ThreadEvent): void; begin(text: string): void; finish(): void; oweTurn(): () => void }[] = []
  const has = (feature: AgentFeature) => features.includes(feature)
  const mirrorBacked = !!agentOptions.mirrorBacked
  const nativeRestore = agentOptions.nativeRestoreFiles ?? (has("native-restore-files") || (has("restore-files") && !mirrorBacked))
  const driverFeatures: readonly AgentFeature[] = nativeRestore
    ? has("native-restore-files")
      ? features
      : [...features, "native-restore-files"]
    : features.filter((feature) => feature !== "native-restore-files")
  let sessionSeq = agentOptions.sessionOffset ?? 0
  let msgSeq = agentOptions.messageOffset ?? 0
  let lastTurnId = 0
  const nextNum = () => (agentOptions.messageOffset !== undefined ? ++msgSeq : calls.length)
  const make = (host: DriverHost): Driver => ({
    id,
    name: `Fake ${id}`,
    features: driverFeatures,
    ...(movesThreads ? { movesThreads } : {}),
    ...(agentOptions.escapesMidPromptSlashCommands ? { escapesMidPromptSlashCommands: true } : {}),
    inspect: async () => host.publish({ state: "ready", models: [{ value: "default", label: "Default", description: "", efforts: [], fast: false, permissionModes: ["default"] }] }),
    refreshUsage: async () => host.publish({ usage: { windows: [{ id: "week", label: "This week", percent: 10 }] } }),
    open(dir, origEmit, options): DriverSession {
      let busy = false
      let assignedId = options.resume
      let owed: { readonly promise: Promise<void>; readonly settle: () => void } | undefined
      const emit = (event: ThreadEvent) => {
        if (event.kind === "status") busy = event.busy
        origEmit(event)
      }
      const turn = (verb: string, text: string) => {
        if (fake.failSend && verb !== "begin") throw new Error("the agent broke")
        calls.push(`${verb} ${text}`)
        if (!busy) {
          assignedId ??= mirrorBacked ? `${id}-session-${++sessionSeq}` : `${id}-session`
          options.onSessionId(assignedId)
        }
        lastTurnId = nextNum()
        emit({ kind: "item", item: { type: "user", id: `u${lastTurnId}`, text } })
        emit({ kind: "status", busy: true })
      }
      sessions.push({
        dir,
        options,
        emit,
        begin: (text) => turn("begin", text),
        finish() {
          emit({ kind: "item", item: { type: "result", id: `r${agentOptions.messageOffset !== undefined ? lastTurnId : calls.length}`, durationMs: 1, isError: false } })
          emit({ kind: "status", busy: false })
        },
        oweTurn() {
          const { promise, resolve } = Promise.withResolvers<void>()
          const settle = () => {
            if (owed?.promise === promise) owed = undefined
            resolve()
          }
          owed = { promise, settle }
          return settle
        },
      })
      return {
        get busy() {
          return busy
        },
        owedTurn: () => owed?.promise,
        send: (text) => turn("send", text),
        ...(has("steer") ? { steer: (text: string) => turn("steer", text) } : {}),
        interrupt: async () => {
          calls.push("interrupt")
          if (!busy || fake.slowInterrupt) return
          busy = false
          emit({ kind: "item", item: { type: "result", id: `r${agentOptions.messageOffset !== undefined ? lastTurnId : calls.length}`, durationMs: 1, isError: false, stopped: true } })
          emit({ kind: "status", busy: false })
        },
        forceStop: () => {
          if (!busy) return false
          calls.push("forceStop")
          busy = false
          emit({ kind: "item", item: { type: "result", id: `r${agentOptions.messageOffset !== undefined ? lastTurnId : calls.length}`, durationMs: 1, isError: false, stopped: true } })
          if (fake.unsent.length) options.onUnsent?.(fake.unsent)
          emit({ kind: "status", busy: false })
          return true
        },
        configure: async (settings) => void calls.push(`configure ${settings.model}`),
        answerPermission: (requestId, answer) => void calls.push(`permission ${requestId} ${answer}`),
        answerQuestion: (requestId) => void calls.push(`question ${requestId}`),
        stopTasks: async (ids) => void calls.push(`tasks ${ids.join(" ")}`),
        ...(has("live-rewind") ? { rewind: async (messageId: string) => (calls.push(`live-rewind ${messageId}`), fake.rewound) } : {}),
        ...(nativeRestore ? { restoreFiles: async (messageId: string) => void calls.push(`restore ${messageId}`) } : {}),
        close: () => void calls.push("close"),
      }
    },
    threads: {
      list: async (checkouts) => (mirrorBacked ? checkouts.flatMap((dir) => host.mirror?.list(id, dir) ?? []) : [...threads]),
      history: async (_dir, threadId) => {
        fake.historyReads++
        await fake.holdHistory
        if (mirrorBacked) return host.mirror?.history(id, threadId) ?? []
        return fake.history ?? [{ type: "user", id: `${threadId}-u1`, text: `From ${id}` }]
      },
      changedAt: async () => (fake.changedReads++, await fake.holdChanged, fake.changed),
      context: async () => (fake.contextReads++, fake.reading),
      ...(has("rename") && !mirrorBacked ? { rename: async (_dir: string, threadId: string, title: string) => void calls.push(`rename ${threadId} ${title}`) } : {}),
      ...(has("fork") && !mirrorBacked
        ? {
            fork: async (_dir: string, threadId: string, copy: { readonly messageId?: string }) => {
              calls.push(["fork", threadId, copy.messageId].filter(Boolean).join(" "))
              return `${threadId}-fork`
            },
          }
        : {}),
      ...(has("delete")
        ? {
            delete: async (_dir: string, threadId: string) => {
              calls.push(`delete ${threadId}`)
              await fake.holdDelete
            },
          }
        : {}),
      ...(has("rewind") && !mirrorBacked ? { rewind: async (_dir: string, threadId: string, messageId: string) => (calls.push(`rewind ${threadId} ${messageId}`), fake.rewound) } : {}),
    },
    ...(has("sign-in") ? { signIn: async () => void calls.push("signIn") } : {}),
    close: () => void calls.push("closed"),
  })
  const fake: { make: typeof make; calls: FakeCalls; sessions: typeof sessions; rewound: Rewound; unsent: QueuedMessage[]; reading?: ContextReading; contextReads: number; historyReads: number; changedReads: number; holdChanged?: Promise<void>; changed?: { readonly stamp: string; readonly at: number }; history?: ThreadItem[]; holdHistory?: Promise<void>; holdDelete?: Promise<void>; failSend?: boolean; slowInterrupt?: boolean } = {
    make,
    calls,
    sessions,
    rewound: { empty: false },
    unsent: [],
    contextReads: 0,
    historyReads: 0,
    changedReads: 0,
  }
  return fake
}
