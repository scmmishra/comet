import { afterEach, beforeEach, expect, test } from "bun:test"
import type { ClientMessage, CoreMessage, TabInfo, ThreadEvent, ThreadItem } from "@comet/protocol"
import { writeFileSync } from "node:fs"
import { basename, join } from "node:path"
import { Delegations } from "../delegate/delegations"
import { ToolSessions } from "../engine/mcp/sessions"
import { Agents } from "../engine/registry"
import { LoopStore, loopDbPath } from "../engine/store"
import { Terminals } from "../engine/terminal/terminals"
import { dispatch } from "../platform/handlers"
import { fakeAgent, repoWithWorktree, tempFolder, until } from "../test-support"
import { openDesktop, type Desktop } from "."

let desktop: Desktop | undefined, store: LoopStore | undefined
beforeEach(() => (process.env.COMET_HOME = tempFolder("home")))
afterEach(() => { desktop?.stop(); store?.close(); desktop = store = undefined })

const tab = (project: string): TabInfo => ({ id: "a", title: "Fix the checkout race", project, terminals: [], agent: "claude", model: "default", permissionMode: "default" })

async function open(project = tempFolder("storefront")) {
  const [claude, codex] = [fakeAgent("claude"), fakeAgent("codex")]
  writeFileSync(join(process.env.COMET_HOME!, "window.json"), JSON.stringify({ tabs: [tab(project)], threads: {}, recent: [] }))
  store = new LoopStore(loopDbPath())
  const agents = new Agents(() => {}, { coreVersion: "0.0.0", compactIdle: () => false }, { claude: claude.make, codex: codex.make }, { store })
  agents.send(() => {})
  await until(() => agents.info("codex")?.state === "ready")
  const tools = new ToolSessions(() => "http://127.0.0.1:0/mcp")
  // What `notices` says at each moment the core asks whether to keep the Mac awake.
  const world = { now: 1_000, asked: [] as string[][], notices: [] as string[][], sent: [] as CoreMessage[] }
  const window = (desktop = openDesktop({
    broadcast: (message) => world.sent.push(message), terminals: new Terminals({ output: () => {}, exit: () => {} }), agents, loopStore: store, delegations: new Delegations(agents, { tools }), tools, now: () => world.now,
    tabClosed: () => {}, worktreeGoing: () => {}, tabsChanged: () => {}, stale: () => {}, turnEnded: () => {}, threadShown: () => {},
    onActiveTurnsChanged: () => world.asked.push(due()), onNoticesChanged: () => world.notices.push(due()),
  }))
  const due = () => window.sessions.notices().filter((notice) => notice.due).map(({ kind }) => kind as string)
  const ask = (message: ClientMessage) => dispatch(window.handlers, message, () => {})
  const send = (text = "Go") => ask({ type: "session.send", tabId: "a", text })
  const notify = (message: string, session = claude.sessions.at(-1)!) => tools.toolsFor(session.options.tools!.authorization)!.call("notify_user", { message }, new AbortController().signal)
  const delegate = async () => {
    void tools.toolsFor(claude.sessions[0]!.options.tools!.authorization)!.call("delegate", { agent: "codex", task: "Look", title: "Look", mode: "async" }, new AbortController().signal)
    await until(() => codex.sessions.length > 0)
    return codex.sessions[0]!
  }
  return { window, claude, codex, world, due, ask, send, notify, delegate, tools, turn: () => claude.sessions.at(-1)! }
}

const permission: ThreadItem = { type: "permission", id: "p1", requestId: "r1", tool: "Bash", kind: "command", detail: "ls", allowSession: true }
const question: ThreadItem = { type: "question", id: "q1", requestId: "r2", questions: [] }
const item = (item: ThreadItem): ThreadEvent => ({ kind: "item", item })
const error = item({ type: "error", id: "e1", message: "Rate limited" })
const idle: ThreadEvent = { kind: "status", busy: false }

test("names each open request of the thread until it is answered", async () => {
  const { window, send, turn, due } = await open()
  await send()
  turn().emit(item(permission)); turn().emit(item(question))
  expect(window.sessions.notices()).toEqual([
    { id: "p1", tabId: "a", kind: "approval", thread: "Fix the checkout race", project: basename(window.store.tab("a").project), due: true },
    { id: "q1", tabId: "a", kind: "question", thread: "Fix the checkout race", project: basename(window.store.tab("a").project), due: true },
  ])
  turn().emit(item({ ...permission, answered: true }))
  expect(due()).toEqual(["question"])
  turn().finish()
  expect(due()).toEqual(["finished"])
})

test("a finished turn counts for 5 minutes, also once its session has closed, and the next turn clears it", async () => {
  const { window, send, turn, due, world } = await open()
  await send()
  turn().finish()
  const [ended] = window.sessions.notices()
  expect(ended).toMatchObject({ id: `${window.store.threadIdOf("a")}:1000`, kind: "finished" })
  window.sessions.endSession("a")
  world.now += 5 * 60_000 - 1
  expect(window.sessions.notices()).toEqual([ended!])
  world.now += 1
  expect(window.sessions.notices()).toEqual([])
  await send(); turn().finish()
  expect(due()).toEqual(["finished"])
  await send()
  expect(window.sessions.notices()).toEqual([])
})

test("tells of the ended turn at the very moment its hold on the Mac's sleep ends, also with a message in the queue that the failure holds", async () => {
  const { send, turn, world } = await open()
  await send()
  turn().finish()
  expect(world.asked.at(-1)).toEqual(["finished"])
  await send(); await send("Next")
  turn().emit(error); turn().emit(idle)
  expect(world.asked.at(-1)).toEqual(["failed"])
})

test("a failed turn counts, and one that was stopped or ended with no result does not", async () => {
  const { window, ask, send, turn, due } = await open()
  await send()
  turn().emit(error); turn().emit(idle)
  expect(due()).toEqual(["failed"])
  await send()
  turn().emit(idle)
  expect(window.sessions.notices()).toEqual([])
  await send()
  await ask({ type: "session.interrupt", tabId: "a" })
  expect(window.sessions.notices()).toEqual([])
  await send()
  turn().emit({ kind: "stopping", since: 1, unresponsive: false }); turn().emit(error); turn().emit(idle)
  expect(window.sessions.notices()).toEqual([])
})

test("an idle status or an error with no turn ends none", async () => {
  const { window, send, turn, world } = await open()
  await send()
  turn().finish()
  const ended = window.sessions.notices()
  world.now += 1
  turn().emit(error); turn().emit(idle)
  expect(window.sessions.notices()).toEqual(ended)
})

test("a finished turn waits while a queued message is about to go out", async () => {
  const { window, send, turn, due } = await open()
  await send(); await send("Next")
  turn().finish()
  expect(due()).toEqual([])
  await until(() => window.sessions.working("a") && window.store.queue("a").messages.length === 0)
  turn().finish()
  expect(due()).toEqual(["finished"])
})

test("nothing of a thread that is stopping is due, and its requests stay the same notices", async () => {
  const { window, send, turn, due } = await open()
  await send()
  turn().emit(item(permission))
  turn().emit({ kind: "stopping", since: 1, unresponsive: false })
  expect(due()).toEqual([])
  expect(window.sessions.notices().map(({ id }) => id)).toEqual(["p1"])
})

test("a delegated task's approval counts at once, and its question only while the thread is quiet", async () => {
  const { window, claude, send, turn, due, delegate } = await open()
  await send()
  const task = await delegate()
  task.emit(item(permission)); task.emit(item(question))
  expect(due()).toEqual(["approval"])
  turn().finish()
  // The agent hears of the question in a turn of its own, and leaves it to the user.
  expect(due()).toEqual(["approval"])
  await until(() => claude.calls.length === 2 && window.store.queue("a").messages.length === 0)
  expect(due()).toEqual(["approval"])
  turn().finish()
  // The task still runs, so the end of the turn waits.
  expect(due()).toEqual(["approval", "question"])
  turn().begin("Again")
  expect(due()).toEqual(["approval"])
  expect(window.sessions.notices().map(({ id }) => id).sort()).toEqual(["p1", "q1"])
})

test("a task's end and failure are no notices of their own", async () => {
  const { send, turn, due, delegate } = await open()
  await send()
  const task = await delegate()
  turn().finish()
  expect(due()).toEqual([])
  task.emit(error); task.emit(idle)
  expect(due()).toEqual([])
})

test("a finished turn waits for the agent's own subagent, and not for a dev server", async () => {
  const { send, turn, due } = await open()
  await send()
  const helper = { id: "s1", description: "Helper", status: "running" as const, background: true, startedAt: 1, toolUses: 0 }
  turn().emit({ kind: "background", tasks: [{ id: "b1", label: "npm run dev", startedAt: 1 }] })
  turn().emit({ kind: "subagent", subagent: { ...helper, items: [] } })
  turn().finish()
  expect(due()).toEqual([])
  turn().emit({ kind: "subagent.meta", subagent: { ...helper, status: "completed" } })
  expect(due()).toEqual(["finished"])
})

test("a thread in a worktree names the project's main checkout", async () => {
  const { repo, worktree } = repoWithWorktree(), { window, send, turn } = await open(worktree)
  await send()
  turn().finish()
  expect(window.sessions.notices().map(({ project }) => project)).toEqual([basename(repo.dir)])
})

test("a message counts for 5 minutes from the middle of a turn, and every tab that shows the thread hears it", async () => {
  const { window, send, turn, notify, world, due } = await open()
  await send()
  await notify(`  ${"The tests pass. ".repeat(20)}`)
  const message = "The tests pass. ".repeat(20).slice(0, 120)
  expect(window.sessions.notices()).toMatchObject([{ id: `${window.store.threadIdOf("a")}:1000`, tabId: "a", kind: "message", message, due: true }])
  expect(world.sent.filter(({ type }) => type === "thread.notice")).toEqual([{ type: "thread.notice", tabId: "a", message }])
  turn().emit({ kind: "status", busy: true })
  expect(due()).toEqual(["message"])
  world.now += 5 * 60_000
  expect(due()).toEqual([])
})

test("a turn sends one message, also once the first no longer counts, and no end after it", async () => {
  const { send, turn, notify, world, due } = await open()
  await send()
  await expect(notify(" ")).rejects.toThrow("cannot be empty")
  await notify("The tests pass.")
  await expect(notify("And the build.")).rejects.toThrow("This turn already sent the user a notification.")
  world.now += 5 * 60_000
  expect(due()).toEqual([])
  await expect(notify("And the build.")).rejects.toThrow("This turn already sent the user a notification.")
  expect(world.sent.filter(({ type }) => type === "thread.notice")).toHaveLength(1)
  turn().finish()
  expect(due()).toEqual([])
  await send()
  await notify("The build passes.")
  turn().finish()
  expect(due()).toEqual(["message"])
  // The next turn may come from the queue, and end, before a device has heard the message.
  await send()
  expect(due()).toEqual(["message"])
  turn().finish()
  expect(due()).toEqual(["message"])
  world.now += 5 * 60_000
  await send()
  turn().finish()
  expect(due()).toEqual(["finished"])
})

test("a message the agent gets in the middle of its work lets it notify the user again", async () => {
  const { send, turn, notify, world } = await open()
  await send()
  await notify("The tests pass.")
  // The agent goes on from its result with a message it had not read, with no idle status between.
  turn().emit(item({ type: "result", id: "r8", durationMs: 1, isError: false }))
  turn().emit(item({ type: "user", id: "u8", text: "Tell me when the build is done too." }))
  await notify("The build is done.")
  await expect(notify("Once more.")).rejects.toThrow("This turn already sent the user a notification.")
  expect(world.sent.filter(({ type }) => type === "thread.notice")).toHaveLength(2)
})

test("a failure replaces the turn's message, and a stop takes it back", async () => {
  const { ask, send, turn, notify, world, due } = await open()
  await send()
  await notify("Almost done.")
  world.now += 1
  turn().emit(error); turn().emit(idle)
  expect(due()).toEqual(["failed"])
  await send()
  await notify("Almost done.")
  turn().emit({ kind: "stopping", since: 1, unresponsive: false })
  expect(due()).toEqual([])
  turn().emit(item({ type: "result", id: "r9", durationMs: 1, isError: false, stopped: true }))
  // The agent goes on with a message it had not read, with no idle status between.
  await notify("Done now.")
  await ask({ type: "session.interrupt", tabId: "a" })
  expect(due()).toEqual([])
})

test("only a thread's agent can notify the user, and not a delegated task's", async () => {
  const { claude, send, delegate, tools, notify } = await open()
  await send()
  const names = (session: (typeof claude.sessions)[number]) => tools.toolsFor(session.options.tools!.authorization)!.tools.map(({ name }) => name)
  expect(names(claude.sessions[0]!)).toContain("notify_user")
  const task = await delegate()
  expect(names(task)).not.toContain("notify_user")
  await expect(notify("Done.", task)).rejects.toThrow("Comet has no tool called notify_user.")
})

test("wakes notice listeners when undo-close restores a tab with a live turn notice", async () => {
  const { window, ask, send, turn, world, due } = await open()
  const savedTab = window.store.tab("a")
  await send()
  turn().finish()
  expect(due()).toEqual(["finished"])
  await ask({ type: "tabs.save", tabs: [], active: undefined })
  expect(due()).toEqual([])
  world.notices.length = 0
  await ask({ type: "tabs.save", tabs: [savedTab], active: "a" })
  expect(world.notices.at(-1)).toEqual(["finished"])
})

test("wakes notice listeners when openKey rebinds a tab onto a busy plugin thread with an open approval", async () => {
  const { window, send, turn, world, due } = await open()
  await window.sessions.openKey("a", { key: "k1", title: "K1" })
  await send()
  turn().emit(item(permission))
  expect(due()).toEqual(["approval"])
  await window.sessions.openKey("a", { key: "k2", title: "K2" })
  expect(due()).toEqual([])
  world.notices.length = 0
  await window.sessions.openKey("a", { key: "k1", title: "K1" })
  expect(world.notices.at(-1)).toEqual(["approval"])
})
