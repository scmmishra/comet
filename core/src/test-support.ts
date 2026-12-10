import { afterAll } from "bun:test"
import type { AgentFeature, AgentId, ContextReading, QueuedMessage, ThreadEvent, ThreadItem } from "@comet/protocol"
import { DELEGATE, LIST_AGENTS } from "./delegate/tools"
import { OPEN_DIFF, OPEN_FILE } from "./desktop/view-pane"
import { ENGINE_TOOLS } from "./engine"
import type { Driver, DriverHost, DriverSession, Rewound, DriverSessionConfig } from "./engine/driver"
import { ToolRegistry } from "./engine/mcp/registry"
import type { Transport } from "./platform/json-rpc"
import { SHOW } from "./visuals/show"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"

/** Full Desktop tool presenter for driver tests exercising Comet tool labels and visuals. */
export const testToolPresenter = new ToolRegistry([...ENGINE_TOOLS, LIST_AGENTS, DELEGATE, SHOW, OPEN_FILE, OPEN_DIFF])

/** Waits until `check` passes. It fails after `ms`, which is below the time a test may take, so the failure names the wait. */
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

/** A temporary folder, removed after the file's tests. */
export function tempFolder(prefix: string) {
  const dir = mkdtempSync(join(tmpdir(), `comet-${prefix}-`))
  tempDirs.push(dir)
  return dir
}

/** Points Comet's data folder at a temporary one for the file's tests, so they never touch ~/.comet. */
export function useTempHome() {
  process.env.COMET_HOME = tempFolder("home")
}

/** A Git repo whose first commit holds `files`, and a way to run git in it. */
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

/**
 * A transport in memory, for a test that plays the peer. `write` gets each line the client writes.
 * `say` sends the client a message, as JSON or as a raw line. `hangUp` ends the lines, as a peer whose
 * process ends does. Closing the transport hangs up too.
 */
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

/** What a fake agent's sessions and threads were asked to do, in order, such as "send hello" or "rename s1 New name". */
type FakeCalls = string[]

export interface FakeAgentOptions {
  readonly mirrorBacked?: boolean
  readonly nativeRestoreFiles?: boolean
  readonly escapesMidPromptSlashCommands?: boolean
  readonly sessionOffset?: number
  readonly messageOffset?: number
}

/**
 * An agent that runs no program, for tests of what the core does around agents. Its sessions record what
 * they are asked, start a session called `<id>-session` on the first message, and stay busy until
 * `finish` ends the turn or a stop does. `threads` lists what the agent has saved, and its optional parts are those `features` names.
 * `movesThreads` says whether its threads can move into worktrees.
 */
export function fakeAgent(
  id: AgentId,
  features: readonly AgentFeature[] = [],
  threads: readonly { readonly id: string; readonly title: string; readonly updatedAt: number }[] = [],
  movesThreads = false,
  agentOptions: FakeAgentOptions = {},
) {
  const calls: FakeCalls = []
  /** Each session opened, in order: what it was opened with, a way to add to its thread, and ways to begin a turn of its own and to end its turn. */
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
        send: (text) => {
          if (fake.failSend) throw new Error("the agent broke")
          turn("send", text)
        },
        ...(has("steer") ? { steer: (text: string) => turn("steer", text) } : {}),
        interrupt: async () => {
          calls.push("interrupt")
          if (!busy) return
          busy = false
          emit({ kind: "item", item: { type: "result", id: `r${agentOptions.messageOffset !== undefined ? lastTurnId : calls.length}`, durationMs: 1, isError: false, stopped: true } })
          emit({ kind: "status", busy: false })
        },
        // A Force stop ends the turn as stopped, and hands back the messages the test says it never read.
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
      list: async (dir) => (mirrorBacked ? (host.mirror?.list(id, dir) ?? []) : [...threads]),
      history: async (_dir, threadId) => {
        await fake.holdHistory
        if (mirrorBacked) return host.mirror?.history(id, threadId) ?? []
        return fake.history ?? [{ type: "user", id: `${threadId}-u1`, text: `From ${id}` }]
      },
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
              if (mirrorBacked) host.mirror?.delete(id, threadId)
              await fake.holdDelete
            },
          }
        : {}),
      ...(has("rewind") && !mirrorBacked ? { rewind: async (_dir: string, threadId: string, messageId: string) => (calls.push(`rewind ${threadId} ${messageId}`), fake.rewound) } : {}),
    },
    ...(has("sign-in") ? { signIn: async () => void calls.push("signIn") } : {}),
    close: () => void calls.push("closed"),
  })
  /**
   * `rewound` is what a rewind answers, `unsent` what a Force stop hands back, and `reading` the context a
   * thread reads at, which `contextReads` counts. `history` is what each thread reads back as, in place of one message. A history read waits for `holdHistory`, and a delete for `holdDelete`. With `failSend`, a session breaks as it gets a message. A test sets them for the case it checks.
   */
  const fake: { make: typeof make; calls: FakeCalls; sessions: typeof sessions; rewound: Rewound; unsent: QueuedMessage[]; reading?: ContextReading; contextReads: number; history?: ThreadItem[]; holdHistory?: Promise<void>; holdDelete?: Promise<void>; failSend?: boolean } = {
    make,
    calls,
    sessions,
    rewound: { empty: false },
    unsent: [],
    contextReads: 0,
  }
  return fake
}
