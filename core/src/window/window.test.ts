import { expect, spyOn, test } from "bun:test"
import type { ClientMessage, CoreMessage, TabInfo } from "@comet/protocol"
import { existsSync, readFileSync, realpathSync, writeFileSync } from "node:fs"
import { basename, join } from "node:path"
import { fakeAgent, gitRepo, tempFolder, until, useTempHome } from "../test-support"
import { Agents } from "../agents/registry"
import { Delegations } from "../delegate/delegations"
import { ToolSessions } from "../tools/sessions"
import { dispatch } from "../handlers"
import { openWindow, type Window } from "."
import * as checkpoints from "../checkpoints"
import { Terminals } from "../terminals"
import { samePath } from "../worktrees"

useTempHome()

const tab = (id: string, project: string): TabInfo => ({ id, title: "New session", project, terminals: [], agent: "claude", model: "default", permissionMode: "default" })
/** Asks the window something as the app does. Resolves to what it answers the app with, and rejects as the app would hear of. */
async function ask(window: Window, message: ClientMessage): Promise<CoreMessage[]> {
  const replies: CoreMessage[] = []
  await dispatch(window.handlers, message, (reply) => replies.push(reply))
  return replies
}
const saveTabs = (window: Window, tabs: TabInfo[], active: string) => ask(window, { type: "tabs.save", tabs, active })
const send = (window: Window, tabId: string, text: string, followUp?: "steer" | "queue") => ask(window, { type: "session.send", tabId, text, ...(followUp ? { followUp } : {}) })
const review = async (window: Window, tabId: string, scope: "turn" | "git" | "thread") => (await ask(window, { type: "review.get", tabId, scope })).flatMap((message) => (message.type === "review" ? message.files : []))
const saved = () => JSON.parse(readFileSync(join(process.env.COMET_HOME!, "window.json"), "utf8"))

/** A window whose saved file holds `state`, the messages it sends, and each thread a tab moved to. */
function open(state: object) {
  writeFileSync(join(process.env.COMET_HOME!, "window.json"), JSON.stringify(state))
  const sent: CoreMessage[] = []
  const stale: string[] = []
  const shown: [string, string | undefined][] = []
  const agents = new Agents(() => {}, { compactIdle: () => false })
  const window = openWindow({
    broadcast: (message) => sent.push(message),
    agents,
    delegations: new Delegations(agents),
    tools: new ToolSessions(() => "http://127.0.0.1:0/mcp"),
    tabClosed: () => {},
    tabsChanged: () => {},
    stale: (project, part) => stale.push(`${part} ${project}`),
    turnEnded: () => {},
    threadShown: (tabId, threadKey) => shown.push([tabId, threadKey]),
  })
  return { window, sent, shown, stale }
}

test("refuses to move a tab whose thread has started, and moves one that has not", async () => {
  const [one, two] = [tempFolder("one"), tempFolder("two")]
  const { window, sent } = open({ tabs: [tab("started", one), tab("fresh", one)], threads: { started: { sessionId: "s1" } }, recent: [] })
  await expect(ask(window, { type: "tab.move", tabId: "started", project: two })).rejects.toThrow("only before its thread starts")
  await ask(window, { type: "tab.move", tabId: "fresh", project: two })
  expect(sent).toContainEqual({ type: "tab.moved", tabId: "fresh", project: two })
  expect(saved().recent[0]).toBe(two)
  // The app's tabs may be older than the move.
  await saveTabs(window, [tab("started", two), tab("fresh", one)], "fresh")
  expect(saved().tabs.map((found: TabInfo) => found.project)).toEqual([one, two])
})

test("drops a closed tab's thread and remembers the folders tabs open, most recent first", async () => {
  const [one, two] = [tempFolder("one"), tempFolder("two")]
  const { window, sent } = open({ tabs: [tab("a", one)], threads: { a: { sessionId: "s1" } }, recent: [one] })
  await saveTabs(window, [tab("b", two)], "b")
  expect(saved().threads).toEqual({})
  expect(sent.at(-1)).toEqual({ type: "recent", projects: [two, one] })
})

test("leaves a deleted folder out of the recent list, and lets an older tab in one still save", async () => {
  const one = tempFolder("one")
  const gone = join(one, "gone")
  const { window, sent } = open({ tabs: [tab("a", gone)], threads: {}, recent: [gone, one] })
  await saveTabs(window, [tab("a", gone), tab("b", one)], "b")
  await window.tabs.greet((message) => sent.push(message))
  expect(sent.filter((message) => message.type === "recent").at(-1)).toEqual({ type: "recent", projects: [one] })
})

test("saves the pane widths the app sends, and greets a client with them before the tabs", async () => {
  const { window, sent } = open({ tabs: [], threads: {}, recent: [] })
  await ask(window, { type: "widths.save", widths: { sidebar: 280, session: "wide" } as never })
  expect(saved().widths).toEqual({ sidebar: 280 })
  await window.tabs.greet((message) => sent.push(message))
  expect(sent.map((message) => message.type)).toEqual(["widths", "recent", "tabs"])
  expect(sent[0]).toEqual({ type: "widths", widths: { sidebar: 280 } })
})

test("greets a client with every tab's session before it reads a transcript", async () => {
  const [one, two] = [tempFolder("one"), tempFolder("two")]
  const { window, sent } = open({ tabs: [tab("a", one), tab("b", two)], threads: { a: { sessionId: "s1" }, b: { sessionId: "s2" } }, recent: [] })
  await window.tabs.greet((message) => sent.push(message))
  const order = sent.flatMap((message) => (message.type === "thread.session" || message.type === "session.history" ? [`${message.type} ${message.tabId}`] : []))
  expect(order).toEqual(["thread.session a", "thread.session b", "session.history a", "session.history b"])
})

test("leaves out a tab that opens a folder that is not there, sends the tabs back, and keeps the rest of the save", async () => {
  const project = tempFolder("kept")
  const { window } = open({ tabs: [tab("a", project)], active: "a", threads: {}, recent: [] })
  const replies: CoreMessage[] = []
  const listed = [{ ...tab("a", project), title: "Renamed" }, tab("gone", "/no/such/folder"), tab("b", project)]
  expect(() => dispatch(window.handlers, { type: "tabs.save", tabs: listed, active: "gone" }, (reply) => replies.push(reply))).toThrow("not a folder")
  const kept = [listed[0]!, listed[2]!]
  expect(saved()).toMatchObject({ tabs: kept, active: "a" })
  expect(replies).toEqual([
    { type: "recent", projects: [project] },
    { type: "tabs", tabs: kept, active: "a" },
  ])
})

test("reopens the tab closed last, in its place, with its thread and layout, and without its terminals", async () => {
  const [one, gone] = [tempFolder("one"), join(tempFolder("two"), "gone")]
  const kept = { ...tab("b", one), terminals: [{ id: "x1", title: "Terminal" }], panelActive: "x1" }
  const { window } = open({
    tabs: [tab("a", one), kept, tab("c", gone)],
    threads: { b: { threadStart: "abc", key: "conv-1" } },
    layouts: { b: { sidebar: "support.inbox", panels: [], hiddenCards: [] } },
    recent: [],
  })
  await saveTabs(window, [tab("a", one), tab("c", gone)], "a")
  await saveTabs(window, [tab("a", one)], "a")
  expect(saved().threads.b).toBeUndefined()

  // The tab closed last sits in a folder that is gone, so the one before it comes back.
  const [reopened] = await ask(window, { type: "tab.reopen" })
  expect(reopened).toEqual({ type: "tab.reopened", tab: { ...tab("b", one), terminals: [] }, index: 1 })
  // A save sent before the app hears of the tab does not list it yet.
  await saveTabs(window, [tab("a", one)], "a")
  await saveTabs(window, [tab("a", one), tab("b", one)], "b")
  expect(saved().threads.b).toEqual({ threadStart: "abc", key: "conv-1" })
  expect(saved().layouts.b).toEqual({ sidebar: "support.inbox", panels: [], hiddenCards: [] })
  // The folder that is gone may come back, such as one on a drive that is not there now.
  expect(saved().closed.map((found: { tab: TabInfo }) => found.tab.id)).toEqual(["c"])
  expect(await ask(window, { type: "tab.reopen" })).toEqual([])
})

test("switches a tab's project back to the branch its thread last ran on, and says when it cannot", async () => {
  const repo = gitRepo({ "a.ts": "one\n" })
  repo.git("checkout", "-q", "-b", "feature")
  const { window, sent, stale } = open({ tabs: [tab("a", repo.dir)], threads: { a: { branch: "main" } }, recent: [] })
  await ask(window, { type: "branch.restore", tabId: "a" })
  expect(stale).toEqual([`space ${repo.dir}`])
  expect(repo.git("branch", "--show-current")).toBe("main")

  // A new thread on the tab has no branch, and the tab hears so.
  await ask(window, { type: "thread.clear", tabId: "a" })
  expect(sent).toContainEqual({ type: "thread.branch", tabId: "a" })
  await expect(ask(window, { type: "branch.restore", tabId: "a" })).rejects.toThrow("no branch")
  // The app waits for the Space to hear that a restore ended, however it did.
  expect(stale).toEqual([`space ${repo.dir}`, `space ${repo.dir}`])
})

test("keeps a plugin thread's queue with the thread when the tab switches to another key, and brings it back", async () => {
  const project = tempFolder("plugin")
  const queued = { id: "m1", text: "Then check the refund" }
  // A paused queue stays put, so coming back shows it without sending.
  const { window, sent } = open({ tabs: [tab("a", project)], threads: { a: { key: "conv-1", queue: [queued], queueHeld: true } }, recent: [] })

  await window.sessions.openKey("a", { key: "conv-2" })
  expect(sent).toContainEqual({ type: "queue", tabId: "a", messages: [], held: false })
  expect(saved().keyed[`${project}\nconv-1`]).toEqual({ key: "conv-1", queue: [queued], queueHeld: true })

  sent.length = 0
  await window.sessions.openKey("a", { key: "conv-1" })
  expect(sent).toContainEqual({ type: "queue", tabId: "a", messages: [queued], held: true })
  expect(saved().threads.a).toEqual({ key: "conv-1", queue: [queued], queueHeld: true })
  expect(saved().keyed).toEqual({ [`${project}\nconv-2`]: { key: "conv-2" } })
})

test("tells plugins when a tab moves to another key, and not when it opens the key it shows", async () => {
  const project = tempFolder("plugin")
  const { window, shown } = open({ tabs: [tab("a", project)], threads: { a: { key: "inbox.conv-1" } }, recent: [] })
  expect(window.store.threadKeyOf("a")).toBe("inbox.conv-1")

  await window.sessions.openKey("a", { key: "inbox.conv-1" })
  expect(shown).toEqual([])
  await window.sessions.openKey("a", { key: "inbox.conv-2" })
  expect(shown).toEqual([["a", "inbox.conv-2"]])
  expect(window.store.threadKeyOf("a")).toBe("inbox.conv-2")
})

test("starts a plugin's new thread with its prompt, and leaves a thread it already started alone", async () => {
  const project = tempFolder("plugin-prompt")
  const { window, claude } = openWithAgents({ tabs: [tab("a", project)], threads: { a: {} }, keyed: { [`${project}\nconv-2`]: { key: "conv-2", sessionId: "c2", agent: "claude" } }, recent: [] })
  await window.sessions.openKey("a", { key: "conv-1", prompt: "Draft a reply" })
  expect(claude.calls).toEqual(["send Draft a reply"])
  await window.sessions.openKey("a", { key: "conv-2", prompt: "Draft a reply" })
  expect(claude.calls).toEqual(["send Draft a reply"])
})

test("keeps a closed tab's plugin thread under its key, and gives it back when the tab reopens", async () => {
  const project = tempFolder("plugin-close")
  const { window } = open({ tabs: [tab("a", project), tab("b", project)], threads: { a: { key: "conv-1", sessionId: "s1" } }, recent: [] })
  await saveTabs(window, [tab("b", project)], "b")
  expect(saved().keyed[`${project}\nconv-1`]).toEqual({ key: "conv-1", sessionId: "s1" })
  await ask(window, { type: "tab.reopen" })
  await saveTabs(window, [tab("a", project), tab("b", project)], "a")
  expect(saved().keyed).toEqual({})
  expect(saved().threads.a).toEqual({ key: "conv-1", sessionId: "s1" })
})

test("refuses to rename, fork or delete a thread that has not started", async () => {
  const project = tempFolder("fresh")
  const { window } = open({ tabs: [tab("a", project)], threads: {}, recent: [] })
  await expect(ask(window, { type: "thread.rename", tabId: "a", title: "Name" })).rejects.toThrow("not started")
  await expect(ask(window, { type: "thread.fork", tabId: "a" })).rejects.toThrow("not started")
  await expect(ask(window, { type: "thread.delete", tabId: "a" })).rejects.toThrow("not started")
})

/** A window over fake agents: Claude with every thread feature, and a Codex that can only run turns. */
function openWithAgents(state: object) {
  const claude = fakeAgent("claude", ["steer", "rewind", "restore-files", "fork", "rename", "delete"], [{ id: "c1", title: "Older", updatedAt: 1 }])
  const codex = fakeAgent("codex", [], [{ id: "x1", title: "Newer", updatedAt: 2 }])
  writeFileSync(join(process.env.COMET_HOME!, "window.json"), JSON.stringify(state))
  const sent: CoreMessage[] = []
  const stale: string[] = []
  const ended: [string, string, string][] = []
  const closed: string[] = []
  let shownChanges = 0
  const agents = new Agents(() => {}, { compactIdle: () => false }, { claude: claude.make, codex: codex.make })
  const window = openWindow({
    broadcast: (message) => sent.push(message),
    agents,
    delegations: new Delegations(agents),
    tools: new ToolSessions(() => "http://127.0.0.1:0/mcp"),
    tabClosed: (tabId) => closed.push(tabId),
    tabsChanged: () => void shownChanges++,
    stale: (project, part) => stale.push(`${part} ${project}`),
    turnEnded: (tabId, threadKey, outcome) => ended.push([tabId, threadKey, outcome]),
    threadShown: () => {},
  })
  return { window, sent, ended, stale, closed, shownChanges: () => shownChanges, claude, codex }
}

test("a session the agent lost is dropped with its rewind, so a restart does not resume it", async () => {
  const project = tempFolder("lost")
  const { window, sent, claude } = openWithAgents({ tabs: [tab("a", project)], threads: { a: { sessionId: "gone", agent: "claude", rewind: { at: "m1", from: "m2" } } }, recent: [] })
  await send(window, "a", "hello")
  claude.sessions[0]!.options.onSessionLost!()
  expect(saved().threads.a).toEqual({ agent: "claude" })
  expect(sent).toContainEqual({ type: "thread.session", tabId: "a" })
})

test("runs a tab on the agent it names, and its thread stays on the agent that started it", async () => {
  const project = tempFolder("agents")
  const { window, sent, claude, codex } = openWithAgents({ tabs: [{ ...tab("a", project), agent: "codex" }], threads: {}, recent: [] })
  await send(window, "a", "hello")
  expect(codex.calls).toEqual(["send hello"])
  expect(claude.calls).toEqual([])
  expect(saved().threads.a).toMatchObject({ sessionId: "codex-session", agent: "codex" })
  expect(sent).toContainEqual({ type: "thread.session", tabId: "a", sessionId: "codex-session", agent: "codex" })
  // The app may still name another agent for the tab. The thread's own agent answers.
  await saveTabs(window, [tab("a", project)], "a")
  await send(window, "a", "again")
  expect(codex.calls).toContain("send again")
  expect(claude.calls).toEqual([])
})

test("a tab that changes its agent before its thread starts opens its session on the new one", async () => {
  const project = tempFolder("agents")
  const { window, claude, codex } = openWithAgents({ tabs: [tab("a", project)], threads: {}, recent: [] })
  await saveTabs(window, [{ ...tab("a", project), agent: "codex" }], "a")
  await send(window, "a", "hello")
  expect(codex.calls).toEqual(["send hello"])
  expect(claude.calls).toEqual([])
})

test("a message sent mid-turn steers an agent that takes one, and queues for an agent that does not", async () => {
  const project = tempFolder("agents")
  const { window, claude, codex } = openWithAgents({ tabs: [tab("a", project), { ...tab("b", project), agent: "codex" }], threads: {}, recent: [] })
  await send(window, "a", "one")
  await send(window, "a", "two", "steer")
  expect(claude.calls).toEqual(["send one", "steer two"])
  await send(window, "b", "one")
  await send(window, "b", "two", "steer")
  expect(codex.calls).toEqual(["send one"])
  expect(saved().threads.b.queue).toMatchObject([{ text: "two" }])
})

test("lists a project's threads across agents, newest first, each with its agent", async () => {
  const project = tempFolder("agents")
  const { window } = openWithAgents({ tabs: [{ ...tab("a", project), agent: "codex" }], threads: { a: { sessionId: "x1", agent: "codex" } }, recent: [] })
  expect(await window.threads.list(project)).toEqual([
    { id: "x1", title: "Newer", updatedAt: 2, agent: "codex", project },
    { id: "c1", title: "Older", updatedAt: 1, agent: "claude", project },
  ])
})

test("resumes a past thread on the agent it ran on, and reads its history from that agent", async () => {
  const project = tempFolder("agents")
  const { window } = openWithAgents({ tabs: [tab("a", project)], threads: {}, recent: [] })
  const replies = await ask(window, { type: "thread.resume", tabId: "a", agent: "codex", threadId: "x1" })
  expect(replies).toEqual([{ type: "session.history", tabId: "a", items: [{ type: "user", id: "x1-u1", text: "From codex" }] }])
  expect(saved().threads.a).toEqual({ sessionId: "x1", agent: "codex" })
})

/** A context reading, as the ring shows it. */
const reading = { percent: 35, tokens: 70_000, maxTokens: 200_000 }

test("sends a thread's history with the reading that arrived while its transcript was read, so the ring stays", async () => {
  const project = tempFolder("agents")
  const { window, claude } = openWithAgents({ tabs: [tab("a", project)], threads: { a: { sessionId: "c1", agent: "claude" } }, recent: [] })
  let release = () => {}
  claude.holdHistory = new Promise<void>((resolve) => (release = resolve))
  const replies: CoreMessage[] = []
  const greeted = window.tabs.greet((message) => replies.push(message))
  // A turn ends while a long transcript is still being read.
  await send(window, "a", "Go on")
  claude.sessions[0]!.emit({ kind: "context", reading })
  release()
  await greeted
  expect(replies.find((message) => message.type === "session.history")).toMatchObject({ context: reading })
})

test("shows a plugin thread that comes back with the reading it kept, so its ring shows", async () => {
  const project = tempFolder("agents")
  const keyed = { [`${project}\nconv-2`]: { key: "conv-2", sessionId: "c1", agent: "claude", context: reading } }
  const { window, sent } = openWithAgents({ tabs: [tab("a", project)], threads: { a: { key: "conv-1" } }, keyed, recent: [] })
  await window.sessions.openKey("a", { key: "conv-2" })
  expect(sent.find((message) => message.type === "session.history")).toEqual({ type: "session.history", tabId: "a", items: [{ type: "user", id: "c1-u1", text: "From claude" }], context: reading })
})

test("refuses what a thread's agent cannot do, and says which agent", async () => {
  const project = tempFolder("agents")
  const { window, codex } = openWithAgents({ tabs: [{ ...tab("a", project), agent: "codex" }], threads: { a: { sessionId: "x1", agent: "codex" } }, recent: [] })
  await expect(ask(window, { type: "thread.rename", tabId: "a", title: "Name" })).rejects.toThrow("Fake codex cannot rename a thread.")
  await expect(ask(window, { type: "thread.fork", tabId: "a" })).rejects.toThrow("Fake codex cannot fork a thread.")
  await expect(ask(window, { type: "thread.delete", tabId: "a" })).rejects.toThrow("Fake codex cannot delete a thread.")
  await expect(ask(window, { type: "thread.rewind", tabId: "a", messageId: "u1", restoreFiles: false })).rejects.toThrow("Fake codex cannot rewind a thread.")
  expect(codex.calls).toEqual([])
})

test("rewinds through the thread's agent, restoring files first when asked, and keeps a transcript the agent already cut", async () => {
  const project = tempFolder("agents")
  const { window, claude, sent } = openWithAgents({ tabs: [tab("a", project)], threads: { a: { sessionId: "c1", agent: "claude", context: reading } }, recent: [] })
  await ask(window, { type: "thread.rewind", tabId: "a", messageId: "u1", restoreFiles: true })
  // The thread keeps its reading until the next reply, so the ring stays.
  expect(sent.find((message) => message.type === "session.history")).toMatchObject({ context: reading })
  expect(claude.calls).toEqual(["restore u1", "close", "rewind c1 u1"])
  expect(saved().threads.a).toMatchObject({ sessionId: "c1", agent: "claude" })
  expect(saved().threads.a.rewind).toBeUndefined()
})

test("renames a thread through its agent, and tells the app the tab's new title", async () => {
  const project = tempFolder("agents")
  const { window, sent, claude } = openWithAgents({ tabs: [tab("a", project)], threads: { a: { sessionId: "c1", agent: "claude" } }, recent: [] })
  await ask(window, { type: "thread.rename", tabId: "a", title: "  Login fix " })
  expect(claude.calls).toEqual(["rename c1 Login fix"])
  expect(sent).toContainEqual({ type: "tab.title", tabId: "a", title: "Login fix" })
  await expect(ask(window, { type: "thread.rename", tabId: "a", title: " " })).rejects.toThrow("needs a name")
  expect(claude.calls).toEqual(["rename c1 Login fix"])
})

test("a session the agent renamed itself names its tab, without a rename back to the agent", async () => {
  const project = tempFolder("agents")
  const { window, sent, claude } = openWithAgents({ tabs: [tab("a", project)], threads: { a: { sessionId: "c1", agent: "claude" } }, recent: [] })
  await send(window, "a", "/rename Probe title")
  claude.sessions.at(-1)!.options.onRenamed!("Probe title")
  expect(sent).toContainEqual({ type: "tab.title", tabId: "a", title: "Probe title" })
  expect(claude.calls).toEqual(["send /rename Probe title"])
})

test("forks a thread under the tab's name, from a message when given, and answers with the copy", async () => {
  const project = tempFolder("agents")
  const { window, claude } = openWithAgents({ tabs: [{ ...tab("a", project), title: "Fix the login form" }], threads: { a: { sessionId: "c1", agent: "claude" } }, recent: [] })
  const replies = await ask(window, { type: "thread.fork", tabId: "a" })
  await ask(window, { type: "thread.fork", tabId: "a", messageId: "u1" })
  expect(claude.calls).toEqual(["fork c1", "fork c1 u1"])
  expect(replies[0]).toEqual({ type: "thread.forked", tabId: "a", agent: "claude", threadId: "c1-fork", title: "Fix the login form (fork)" })
})

test("deletes a thread through its agent, and starts the tab afresh", async () => {
  const project = tempFolder("agents")
  const { window, sent, claude } = openWithAgents({ tabs: [tab("a", project)], threads: { a: { sessionId: "c1", agent: "claude" } }, recent: [] })
  await ask(window, { type: "thread.delete", tabId: "a" })
  expect(claude.calls).toEqual(["delete c1"])
  expect(saved().threads.a).toEqual({})
  expect(sent).toContainEqual({ type: "thread.session", tabId: "a" })
  expect(sent).toContainEqual({ type: "session.history", tabId: "a", items: [] })
})

test("a fork and a delete send the repo's threads again, to every folder that lists them, once the agent is done", async () => {
  const repo = gitRepo({ "a.txt": "one\n" })
  const side = join(tempFolder("worktree"), "side")
  repo.git("worktree", "add", "-q", "-b", "side", side)
  const { window, claude, stale } = openWithAgents({ tabs: [tab("a", side), tab("other", tempFolder("other"))], threads: { a: { sessionId: "c1", agent: "claude" } }, recent: [] })
  await ask(window, { type: "thread.fork", tabId: "a" })
  expect(claude.calls.at(-1)).toBe("fork c1")
  const lists = stale.filter((entry) => entry.startsWith("threads "))
  expect(lists.map((entry) => realpathSync(entry.slice("threads ".length))).sort()).toEqual([realpathSync(repo.dir), realpathSync(side)].sort())
  stale.length = 0
  await ask(window, { type: "thread.delete", tabId: "a" })
  expect(stale.filter((entry) => entry.startsWith("threads "))).toEqual(lists)
})

test("a rewind the agent resumes before hides the rewound messages, and the next session resumes there until its turn ends", async () => {
  const project = tempFolder("agents")
  const { window, sent, claude } = openWithAgents({ tabs: [tab("a", project)], threads: { a: { sessionId: "c1", agent: "claude" } }, recent: [] })
  claude.rewound = { empty: false, resumeAt: "a0" }
  // The fake's history holds one message, c1-u1, so a rewind to it leaves the thread empty.
  await ask(window, { type: "thread.rewind", tabId: "a", messageId: "c1-u1", restoreFiles: false })
  expect(saved().threads.a.rewind).toEqual({ at: "a0", from: "c1-u1" })
  expect(sent.findLast((message) => message.type === "session.history")).toEqual({ type: "session.history", tabId: "a", items: [] })
  await send(window, "a", "Try again")
  const { options } = claude.sessions.at(-1)!
  expect(options).toMatchObject({ resume: "c1", resumeAt: "a0" })
  options.onResumedAt!()
  expect(saved().threads.a.rewind).toBeUndefined()
})

test("a rewind to the first message leaves the tab to start a new session", async () => {
  const project = tempFolder("agents")
  const { window, sent, claude } = openWithAgents({ tabs: [tab("a", project)], threads: { a: { sessionId: "c1", agent: "claude" } }, recent: [] })
  claude.rewound = { empty: true }
  await ask(window, { type: "thread.rewind", tabId: "a", messageId: "c1-u1", restoreFiles: false })
  expect(saved().threads.a.sessionId).toBeUndefined()
  expect(sent).toContainEqual({ type: "thread.session", tabId: "a" })
  expect(sent).toContainEqual({ type: "session.history", tabId: "a", items: [] })
})

const codexTab = (id: string, project: string): TabInfo => ({ ...tab(id, project), agent: "codex" })

test("sends the next queued message once the turn ends", async () => {
  const project = tempFolder("queue")
  const { window, codex } = openWithAgents({ tabs: [codexTab("a", project)], threads: {}, recent: [] })
  await send(window, "a", "one")
  await send(window, "a", "two")
  await send(window, "a", "three")
  codex.sessions[0]!.finish()
  await until(() => codex.calls.includes("send two"))
  expect(codex.calls).toEqual(["send one", "send two"])
  expect(saved().threads.a.queue).toMatchObject([{ text: "three" }])
})

test("puts the messages a turn ended without first in the queue, and holds it after a failure", async () => {
  const project = tempFolder("queue")
  const { window, sent, codex } = openWithAgents({ tabs: [codexTab("a", project)], threads: {}, recent: [] })
  await send(window, "a", "one")
  await send(window, "a", "two")
  const session = codex.sessions[0]!
  session.emit({ kind: "item", item: { type: "error", id: "e1", message: "Claude Code exited before it finished the turn." } })
  session.options.onUnsent!([{ id: "steer", text: "Also check the tests" }])
  session.emit({ kind: "status", busy: false })
  expect(saved().threads.a).toMatchObject({ queue: [{ id: "steer", text: "Also check the tests" }, { text: "two" }], queueHeld: true })
  expect(sent.at(-1)).toMatchObject({ type: "queue", tabId: "a", messages: [{ id: "steer" }, { text: "two" }], held: true })
  await Bun.sleep(10)
  expect(codex.calls).toEqual(["send one"])
})

test("holds the queue after a Force stop, with the messages the turn never read first", async () => {
  const project = tempFolder("queue")
  const { window, codex } = openWithAgents({ tabs: [codexTab("a", project)], threads: {}, recent: [] })
  codex.unsent = [{ id: "steer", text: "Also check the tests" }]
  await send(window, "a", "one")
  await send(window, "a", "two")
  await ask(window, { type: "session.forceStop", tabId: "a" })
  expect(codex.calls).toEqual(["send one", "forceStop", "close"])
  expect(saved().threads.a).toMatchObject({ queue: [{ id: "steer" }, { text: "two" }], queueHeld: true })
  await Bun.sleep(10)
  expect(codex.calls).toEqual(["send one", "forceStop", "close"])
  await ask(window, { type: "queue.resume", tabId: "a" })
  await until(() => codex.calls.includes("send Also check the tests"))
})

test("holds the queue after a stop or an error, until it is resumed", async () => {
  const project = tempFolder("queue")
  const { window, sent, codex } = openWithAgents({ tabs: [codexTab("a", project), codexTab("b", project)], threads: {}, recent: [] })
  await send(window, "a", "one")
  await send(window, "a", "two")
  await ask(window, { type: "session.interrupt", tabId: "a" })
  await until(() => !!saved().threads.a.queueHeld)
  expect(sent).toContainEqual({ type: "queue", tabId: "a", messages: [expect.objectContaining({ text: "two" })], held: true })
  expect(codex.calls).not.toContain("send two")
  await ask(window, { type: "queue.resume", tabId: "a" })
  await until(() => codex.calls.includes("send two"))
  expect(saved().threads.a.queue).toEqual([])

  await send(window, "b", "one")
  await send(window, "b", "two")
  const session = codex.sessions.at(-1)!
  session.emit({ kind: "item", item: { type: "error", id: "e1", message: "lost" } })
  session.emit({ kind: "status", busy: false })
  await until(() => !!saved().threads.b.queueHeld)
  expect(saved().threads.b.queue).toMatchObject([{ text: "two" }])
})

test("sends a queued message into the running turn when asked, and keeps it queued for an agent that takes none", async () => {
  const project = tempFolder("queue")
  const { window, claude, codex } = openWithAgents({ tabs: [tab("a", project), codexTab("b", project)], threads: {}, recent: [] })
  await send(window, "a", "one")
  await send(window, "a", "/compact")
  await ask(window, { type: "queue.send", tabId: "a", id: saved().threads.a.queue[0].id })
  expect(claude.calls).toEqual(["send one", "steer /compact"])
  expect(saved().threads.a.queue).toEqual([])

  await send(window, "b", "one")
  await send(window, "b", "two")
  await ask(window, { type: "queue.send", tabId: "b", id: saved().threads.b.queue[0].id })
  expect(codex.calls).toEqual(["send one"])
  expect(saved().threads.b.queue).toMatchObject([{ text: "two" }])
})

test("tells the plugin how each turn of its thread ended", async () => {
  const project = tempFolder("outcome")
  const { window, ended, codex } = openWithAgents({ tabs: [codexTab("a", project)], threads: {}, recent: [] })
  await window.sessions.openKey("a", { key: "inbox.conv-1", prompt: "Draft a reply" })
  codex.sessions[0]!.finish()
  expect(ended).toEqual([["a", "inbox.conv-1", "done"]])
  await send(window, "a", "again")
  await ask(window, { type: "session.interrupt", tabId: "a" })
  expect(ended.at(-1)).toEqual(["a", "inbox.conv-1", "interrupted"])
  await send(window, "a", "once more")
  codex.sessions[0]!.emit({ kind: "status", busy: false })
  expect(ended.at(-1)).toEqual(["a", "inbox.conv-1", "error"])
})

test("a turn goes on while its thread is away, and its session closes once the turn ends there", async () => {
  const project = tempFolder("parked")
  const { window, sent, ended, codex } = openWithAgents({ tabs: [codexTab("a", project)], threads: {}, recent: [] })
  await window.sessions.openKey("a", { key: "inbox.conv-1", prompt: "Draft a reply" })
  await window.sessions.openKey("a", { key: "inbox.conv-2" })
  expect(codex.calls).toEqual(["send Draft a reply"])
  sent.length = 0
  codex.sessions[0]!.finish()
  expect(ended).toEqual([["a", "inbox.conv-1", "done"]])
  expect(codex.calls).toEqual(["send Draft a reply", "close"])
  // Nothing of the away thread shows in the thread the tab moved to.
  expect(sent.filter((message) => message.type === "session.event")).toEqual([])
  expect(saved().keyed[`${project}\ninbox.conv-1`]).toMatchObject({ sessionId: "codex-session" })
})

test("a thread that comes back mid-turn shows as running, on the session that kept going", async () => {
  const project = tempFolder("parked")
  const { window, sent, codex } = openWithAgents({ tabs: [codexTab("a", project)], threads: {}, recent: [] })
  await window.sessions.openKey("a", { key: "inbox.conv-1", prompt: "Draft a reply" })
  await window.sessions.openKey("a", { key: "inbox.conv-2" })
  sent.length = 0
  await window.sessions.openKey("a", { key: "inbox.conv-1" })
  expect(sent).toContainEqual({ type: "session.event", tabId: "a", event: { kind: "status", busy: true } })
  codex.sessions[0]!.finish()
  expect(codex.calls).toEqual(["send Draft a reply"])
  expect(sent).toContainEqual({ type: "session.event", tabId: "a", event: { kind: "status", busy: false } })
})

test("lists the files a turn changed under its answer, and again when the thread is read back", async () => {
  const repo = gitRepo({ "a.txt": "one\n" })
  const { window, sent, codex } = openWithAgents({ tabs: [codexTab("a", repo.dir)], threads: {}, recent: [] })
  await send(window, "a", "Change it")
  repo.write("a.txt", "two\n")
  codex.sessions[0]!.finish()
  const changes = () => sent.flatMap((message) => (message.type === "session.event" && message.event.kind === "item" && message.event.item.type === "changes" ? [message.event.item] : []))
  await until(() => changes().length > 0)
  expect(changes()).toMatchObject([{ id: "changes:u1", files: [{ path: "a.txt" }] }])
  expect(await review(window, "a", "turn")).toMatchObject([{ path: "a.txt" }])
  expect(saved().threads.a.turnChanges.u1).toMatchObject([{ path: "a.txt" }])
})

test("stopping the window closes the sessions that run while their thread is away", async () => {
  const project = tempFolder("parked")
  const { window, codex } = openWithAgents({ tabs: [codexTab("a", project)], threads: {}, recent: [] })
  await window.sessions.openKey("a", { key: "inbox.conv-1", prompt: "Draft a reply" })
  await window.sessions.openKey("a", { key: "inbox.conv-2" })
  window.stop()
  expect(codex.calls).toEqual(["send Draft a reply", "close"])
})

test("Review says why it could not read a thread's changes, and shows none for a folder that is not a Git repo", async () => {
  const repo = gitRepo({ "a.txt": "one\n" })
  const missing = "0123456789abcdef0123456789abcdef01234567"
  const { window } = openWithAgents({ tabs: [codexTab("a", repo.dir), codexTab("b", tempFolder("plain"))], threads: { a: { turnFrom: missing, turnTo: missing } }, recent: [] })
  await expect(review(window, "a", "turn")).rejects.toThrow("Review could not read the changes. git ")
  expect(await review(window, "b", "git")).toEqual([])
})

test("keeps the checkpoints of a plugin's thread that no tab shows", async () => {
  const repo = gitRepo({ "a.txt": "one\n" })
  const kept = (await checkpoints.capture(repo.dir))!
  repo.write("a.txt", "two\n")
  const dropped = (await checkpoints.capture(repo.dir))!
  openWithAgents({ tabs: [codexTab("a", repo.dir)], threads: {}, keyed: { [`${repo.dir}\ninbox.conv-1`]: { key: "inbox.conv-1", turnTo: kept } }, recent: [] })
  const refs = () => repo.git("for-each-ref", "--format=%(refname:lstrip=-1)", "refs/comet/")
  await until(() => !refs().includes(dropped))
  expect(refs()).toBe(kept)
})

test("a turn's end asks for the project's Space card again, as the turn may have switched branch or changed files", async () => {
  const project = tempFolder("space")
  const { window, stale, codex } = openWithAgents({ tabs: [codexTab("a", project)], threads: {}, recent: [] })
  await send(window, "a", "one")
  expect(stale).toEqual([])
  codex.sessions[0]!.finish()
  expect(stale).toEqual([`space ${project}`])
})

/** A window with one agent, whose threads can move into worktrees unless `moves` is false, and a repo with a worktree on `side`. */
function openInRepo(threads: { id: string; title: string; updatedAt: number }[] = [], moves = true) {
  const repo = gitRepo({ "a.txt": "one\n" })
  const worktree = join(tempFolder("worktree"), "side")
  repo.git("worktree", "add", "-q", "-b", "side", worktree)
  const id = "claude"
  const agent = fakeAgent(id, [], threads, moves)
  const tabIn = (dir: string): TabInfo => ({ ...tab("a", dir), agent: id })
  writeFileSync(join(process.env.COMET_HOME!, "window.json"), JSON.stringify({ tabs: [tabIn(repo.dir)], threads: {}, recent: [] }))
  const sent: CoreMessage[] = []
  const agents = new Agents(() => {}, { compactIdle: () => false }, { [id]: agent.make })
  const tools = new ToolSessions(() => "http://127.0.0.1:0/mcp")
  const window = openWindow({ broadcast: (message) => sent.push(message), agents, delegations: new Delegations(agents), tools, tabClosed: () => {}, tabsChanged: () => {}, stale: () => {}, turnEnded: () => {}, threadShown: () => {} })
  const moved = () => sent.find((message): message is Extract<CoreMessage, { type: "tab.moved" }> => message.type === "tab.moved")
  return { repo, worktree, agent, window, sent, tools, moved, tabIn }
}

test("moves a thread into the worktree its agent entered once its turn ends, and resumes it there", async () => {
  const { repo, worktree, agent, window, moved, tabIn } = openInRepo()
  await send(window, "a", "Work in a worktree")
  agent.sessions[0]!.options.onMoved!(worktree)
  expect(moved()).toBeUndefined()
  agent.sessions[0]!.finish()
  await until(() => !!moved())
  expect(moved()!.project).toBe(worktree)
  // A save the app sent before it heard still names the old folder.
  await saveTabs(window, [tabIn(repo.dir)], "a")
  expect(saved().tabs[0].project).toBe(worktree)
  expect(agent.calls).toContain("close")
  expect(saved().threads.a).toMatchObject({ sessionId: "claude-session", branch: "side", movedAt: "u1" })
  expect(saved().moved).toEqual({ "claude\nclaude-session": worktree })
  await send(window, "a", "Go on")
  expect(agent.sessions[1]!.dir).toBe(worktree)
  expect(agent.sessions[1]!.options.resume).toBe("claude-session")
})

test("offers Comet's move tool to an agent whose threads can move, and moves its thread after the turn", async () => {
  const { worktree, agent, window, tools: sessions, moved } = openInRepo()
  await send(window, "a", "Work in a worktree")
  const tools = sessions.toolsFor(agent.sessions[0]!.options.tools!.authorization)!
  expect(tools.tools.map((tool) => tool.name)).toContain("move_to_worktree")
  expect(agent.sessions[0]!.options.tools!.instructions).toContain("move_to_worktree")
  await expect(tools.call("move_to_worktree", { path: tempFolder("elsewhere") }, new AbortController().signal)).rejects.toThrow("not a checkout")
  expect((await tools.call("move_to_worktree", { path: worktree }, new AbortController().signal)).text).toContain(worktree)
  agent.sessions[0]!.finish()
  await until(() => !!moved())
  expect(moved()!.project).toBe(worktree)
})

test("gives Comet's move tool only to an agent whose threads can move, and its show tool only to one whose threads draw it", async () => {
  const { agent, window, tools } = openInRepo([], false)
  await send(window, "a", "Hi")
  expect(tools.toolsFor(agent.sessions[0]!.options.tools!.authorization)!.tools.map((tool) => tool.name)).toEqual(["list_agents", "delegate", "open_file", "open_diff"])
})

test("opens a file or a diff in the view pane of the agent's own tab, while its thread is on show there", async () => {
  const { repo, agent, window, tools: sessions, sent } = openInRepo()
  await send(window, "a", "Show me a.txt")
  const tools = sessions.toolsFor(agent.sessions[0]!.options.tools!.authorization)!
  const signal = new AbortController().signal
  const last = (type: string) => sent.findLast((message) => message.type === type)

  await tools.call("open_file", { path: "a.txt", line: 2 }, signal)
  expect(last("file.show")).toEqual({ type: "file.show", tabId: "a", path: join(repo.dir, "a.txt"), line: 2 })
  await expect(tools.call("open_file", { path: "b.txt" }, signal)).rejects.toThrow("No file is at b.txt.")

  await expect(tools.call("open_diff", {}, signal)).rejects.toThrow("There are no uncommitted changes, as they are now.")
  writeFileSync(join(repo.dir, "a.txt"), "two\n")
  await tools.call("open_diff", { path: join(repo.dir, "a.txt") }, signal)
  expect(last("review.show")).toEqual({ type: "review.show", tabId: "a", scope: "git", path: "a.txt" })
  await expect(tools.call("open_diff", { path: "b.txt" }, signal)).rejects.toThrow("b.txt is not among the uncommitted changes, as they are now. Those are, from the repo's root: a.txt.")
  await expect(tools.call("open_diff", { scope: "everything" }, signal)).rejects.toThrow("`scope` is one of: thread, git, branch, turn.")

  // A cleared thread's session no longer speaks for the tab.
  await ask(window, { type: "thread.clear", tabId: "a" })
  await expect(tools.call("open_file", { path: "a.txt" }, signal)).rejects.toThrow("no longer on show in its tab")
})

test("finds a changed file for a project in a folder of its repo, which Review lists from the repo's root", async () => {
  const repo = gitRepo({ "app/src/a.ts": "one\n" })
  const project = join(repo.dir, "app")
  writeFileSync(join(process.env.COMET_HOME!, "window.json"), JSON.stringify({ tabs: [tab("a", project)], threads: {}, recent: [] }))
  const sent: CoreMessage[] = []
  const agent = fakeAgent("claude")
  const agents = new Agents(() => {}, { compactIdle: () => false }, { claude: agent.make })
  const sessions = new ToolSessions(() => "http://127.0.0.1:0/mcp")
  const window = openWindow({ broadcast: (message) => sent.push(message), agents, delegations: new Delegations(agents), tools: sessions, tabClosed: () => {}, tabsChanged: () => {}, stale: () => {}, turnEnded: () => {}, threadShown: () => {} })
  await send(window, "a", "Show me the diff")
  const tools = sessions.toolsFor(agent.sessions[0]!.options.tools!.authorization)!
  writeFileSync(join(project, "src/a.ts"), "two\n")
  const signal = new AbortController().signal
  for (const path of ["src/a.ts", join(project, "src/a.ts"), "app/src/a.ts"]) {
    await tools.call("open_diff", { path }, signal)
    expect(sent.findLast((message) => message.type === "review.show")).toEqual({ type: "review.show", tabId: "a", scope: "git", path: "app/src/a.ts" })
  }
})

test("lists a repo's threads from every checkout, each in the folder it runs in now", async () => {
  const { repo, worktree, agent, window, moved } = openInRepo([{ id: "claude-session", title: "Here", updatedAt: 1 }])
  const [before] = await window.threads.list(worktree)
  expect(samePath(before!.project, repo.dir)).toBe(true)
  await send(window, "a", "Work in a worktree")
  agent.sessions[0]!.options.onMoved!(worktree)
  agent.sessions[0]!.finish()
  await until(() => !!moved())
  expect(await window.threads.list(repo.dir)).toMatchObject([{ id: "claude-session", project: worktree }])
})

test("refuses a rewind to the message whose turn moved the thread, or to one before it", async () => {
  const project = tempFolder("moved")
  const { window } = openWithAgents({ tabs: [tab("a", project)], threads: { a: { sessionId: "s", agent: "claude", movedAt: "s-u1" } }, recent: [] })
  await expect(ask(window, { type: "thread.rewind", tabId: "a", messageId: "s-u1", restoreFiles: false })).rejects.toThrow("moved into this worktree")
})

test("removes the worktree a tab works in, once no other tab works there", async () => {
  const { repo, window, tabIn } = openInRepo()
  const made = join(tempFolder("made"), "made")
  repo.git("worktree", "add", "-q", "-b", "made", made)
  const [one, two] = [{ ...tabIn(made), id: "b" }, { ...tabIn(made), id: "c" }]
  await saveTabs(window, [one, two], "b")
  // The repo shows once among the recent folders, by its main checkout.
  expect(samePath(saved().recent[0], repo.dir)).toBe(true)
  await expect(ask(window, { type: "worktree.remove", tabId: "b" })).rejects.toThrow("other tabs")
  await saveTabs(window, [one], "b")
  expect(await ask(window, { type: "worktree.remove", tabId: "b" })).toEqual([{ type: "worktree.removed", tabId: "b" }])
  expect(existsSync(made)).toBe(false)
  await saveTabs(window, [tabIn(repo.dir)], "a")
  await expect(ask(window, { type: "worktree.remove", tabId: "a" })).rejects.toThrow("main checkout")
})

test("sends a thread's first message from a new worktree named from it, once the tab has moved there", async () => {
  const { repo, agent, window, sent } = openInRepo()
  await ask(window, { type: "session.send", tabId: "a", text: "Add tests", newWorktree: true })
  const made = agent.sessions[0]!.dir
  expect(made).toContain(join("worktrees", basename(repo.dir), "add-tests"))
  expect(agent.calls).toEqual(["send Add tests"])
  expect(saved().tabs[0].project).toBe(made)
  const order = sent.flatMap((message) => (message.type === "tab.moved" || message.type === "session.event" ? [message.type] : []))
  expect(order.slice(0, 2)).toEqual(["tab.moved", "session.event"])
})

test("holds what else a tab is asked for while its worktree is made, and makes one worktree", async () => {
  const { repo, agent, window } = openInRepo()
  const asked = ask(window, { type: "session.send", tabId: "a", text: "Add tests", newWorktree: true })
  await ask(window, { type: "session.send", tabId: "a", text: "And docs" })
  await ask(window, { type: "session.send", tabId: "a", text: "And types", newWorktree: true })
  await expect(ask(window, { type: "tab.move", tabId: "a", project: tempFolder("elsewhere") })).rejects.toThrow("only before its thread starts")
  await asked
  expect(agent.calls).toEqual(["send Add tests"])
  expect(saved().threads.a.queue).toMatchObject([{ text: "And docs" }, { text: "And types" }])
  expect(repo.git("branch", "--list", "comet/*").split("\n")).toHaveLength(1)
})

test("gives a message back and removes its worktree when the tab closed while it was made", async () => {
  const { repo, agent, window, sent } = openInRepo()
  const replies: CoreMessage[] = []
  const asked = dispatch(window.handlers, { type: "session.send", tabId: "a", text: "Add tests", newWorktree: true }, (reply) => replies.push(reply))
  await saveTabs(window, [], "a")
  await expect(asked).rejects.toThrow("could not find the tab")
  expect(replies).toEqual([{ type: "session.unsent", tabId: "a", text: "Add tests", images: [] }])
  expect(sent.some((message) => message.type === "tab.moved")).toBe(false)
  expect(repo.git("worktree", "list").split("\n").filter((line) => line.includes("add-tests"))).toEqual([])
  expect(agent.calls).toEqual([])
  expect(window.store.saved.threads).toEqual({})
})

test("a tab stays in its folder from the moment its first message is on its way", async () => {
  const { agent, window, repo } = openInRepo()
  const elsewhere = tempFolder("elsewhere")
  const asked = send(window, "a", "Go")
  await expect(ask(window, { type: "tab.move", tabId: "a", project: elsewhere })).rejects.toThrow("only before its thread starts")
  await asked
  expect(agent.sessions[0]!.dir).toBe(repo.dir)
  expect(agent.calls).toEqual(["send Go"])
})

/** Holds the checkpoint of `dir` until it is let go, so a test acts while a thread moves there. `reached` resolves once Git is asked for it. */
function holdCapture(dir: string) {
  const { promise: reached, resolve: reach } = Promise.withResolvers<void>()
  const { promise: held, resolve: release } = Promise.withResolvers<void>()
  const spy = spyOn(checkpoints, "capture").mockImplementation(async (asked) => {
    if (asked !== dir) return undefined
    reach()
    await held
    return undefined
  })
  return { reached, letGo: () => (release(), spy.mockRestore()) }
}

test("a message sent while a thread moves runs to its end, and the thread moves then", async () => {
  const { worktree, agent, window, moved } = openInRepo()
  await send(window, "a", "Work in a worktree")
  const capture = holdCapture(worktree)
  agent.sessions[0]!.options.onMoved!(worktree)
  agent.sessions[0]!.finish()
  await capture.reached
  await send(window, "a", "One more")
  capture.letGo()
  await Bun.sleep(50)
  expect(agent.calls).toEqual(["send Work in a worktree", "send One more"])
  expect(moved()).toBeUndefined()
  agent.sessions[0]!.finish()
  await until(() => !!moved())
  expect(agent.calls.at(-1)).toBe("close")
  expect(window.store.tab("a").project).toBe(worktree)
})

test("a queued message goes out in the new folder once its thread has moved", async () => {
  const { worktree, agent, window, moved } = openInRepo()
  await send(window, "a", "Work in a worktree")
  await send(window, "a", "Then test it")
  agent.sessions[0]!.options.onMoved!(worktree)
  agent.sessions[0]!.finish()
  await until(() => agent.sessions.length === 2)
  expect(moved()!.project).toBe(worktree)
  expect(agent.sessions[1]!.dir).toBe(worktree)
  expect(agent.calls.at(-1)).toBe("send Then test it")
})

test("a thread another took the place of while it moved stays where it was", async () => {
  const { repo, worktree, agent, window, moved } = openInRepo([{ id: "other", title: "Other", updatedAt: 1 }])
  await send(window, "a", "Work in a worktree")
  const capture = holdCapture(worktree)
  agent.sessions[0]!.options.onMoved!(worktree)
  agent.sessions[0]!.finish()
  await capture.reached
  await ask(window, { type: "thread.resume", tabId: "a", agent: "claude", threadId: "other" })
  capture.letGo()
  await Bun.sleep(50)
  expect(moved()).toBeUndefined()
  expect(window.store.saved.moved).toEqual({})
  expect(window.store.tab("a").project).toBe(repo.dir)
  expect(window.store.thread("a")).toMatchObject({ sessionId: "other", agent: "claude" })
  expect(window.store.thread("a").movedAt).toBeUndefined()
})

test("a tab that moves ends the session it has, and one whose terminal goes ends its shell", async () => {
  const { agent, window } = openInRepo()
  await send(window, "a", "Go")
  agent.sessions[0]!.finish()
  // A session the agent lost leaves a tab with no thread, whose session still runs in the old folder.
  agent.sessions[0]!.options.onSessionLost!()
  const retain = spyOn(Terminals.prototype, "retain")
  await saveTabs(window, [{ ...window.store.tab("a"), terminals: [{ id: "x1", title: "Terminal" }] }], "a")
  expect(retain.mock.lastCall).toEqual([new Set(["x1"])])
  retain.mockRestore()
  const elsewhere = tempFolder("elsewhere")
  await ask(window, { type: "tab.move", tabId: "a", project: elsewhere })
  expect(agent.calls.at(-1)).toBe("close")
  await send(window, "a", "Again")
  expect(agent.sessions[1]!.dir).toBe(elsewhere)
})

test("a closed tab ends what ran for it, and an unfinished change of its thread does not come back", async () => {
  const project = tempFolder("closing")
  const { window, claude, closed, shownChanges } = openWithAgents({ tabs: [tab("a", project), tab("b", project)], active: "a", threads: { zzz: { sessionId: "orphan" } }, recent: [] })
  await send(window, "a", "Go")
  const before = shownChanges()
  await saveTabs(window, [tab("b", project)], "b")
  expect(claude.calls).toContain("close")
  expect(closed).toEqual(["a"])
  expect(shownChanges()).toBeGreaterThan(before)
  window.store.updateThread("a", { branch: "late" })
  expect(window.store.saved.threads).toEqual({})
})

test("a reopened tab is told its session and its thread, even when this Comet lacks its agent", async () => {
  const project = tempFolder("reopen")
  const { window, sent } = openWithAgents({ tabs: [tab("a", project), tab("b", project)], threads: { a: { sessionId: "c1", agent: "claude" }, b: { sessionId: "g1", agent: "gone" } }, recent: [] })
  await saveTabs(window, [], "")
  const back: CoreMessage[] = []
  const reply = (message: CoreMessage) => void back.push(message)
  dispatch(window.handlers, { type: "tabs.save", tabs: [tab("a", "/somewhere/else"), tab("b", project)], active: "a" }, reply)
  await until(() => back.some((message) => message.type === "session.history" && message.tabId === "b"))
  expect(back).toContainEqual({ type: "thread.session", tabId: "a", sessionId: "c1", agent: "claude" })
  expect(back).toContainEqual({ type: "session.history", tabId: "a", items: [{ type: "user", id: "c1-u1", text: "From claude" }] })
  expect(sent.some((message) => message.type === "error" && message.message.includes("could not read the thread"))).toBe(true)
  // The folder is the core's, whatever the app's copy says.
  expect(saved().tabs[0].project).toBe(project)
})

test("a message with an image the agents cannot read comes back with its worktree unmade", async () => {
  const { repo, window } = openInRepo()
  const replies: CoreMessage[] = []
  const images = [{ mediaType: "image/bmp", data: "Qk0=" }] as never
  await expect(dispatch(window.handlers, { type: "session.send", tabId: "a", text: "Look", images, newWorktree: true }, (reply) => replies.push(reply))).rejects.toThrow()
  expect(replies).toEqual([{ type: "session.unsent", tabId: "a", text: "Look", images }])
  expect(() => dispatch(window.handlers, { type: "session.send", tabId: "a", text: "Look", images }, () => {})).toThrow()
  expect(repo.git("branch", "--list", "comet/*")).toBe("")
})

test("gives a message back when its worktree cannot be made, or its thread has started", async () => {
  const image = { mediaType: "image/png", data: "iVBORw==" } as const
  const repo = gitRepo({ "a.txt": "one\n" })
  const { window, claude } = openWithAgents({ tabs: [tab("plain", tempFolder("plain")), tab("started", repo.dir)], threads: { started: { sessionId: "c1", agent: "claude" } }, recent: [] })
  for (const tabId of ["plain", "started"]) {
    const replies: CoreMessage[] = []
    const asked = dispatch(window.handlers, { type: "session.send", tabId, text: "Add tests", images: [image], newWorktree: true }, (reply) => replies.push(reply))
    await expect(asked).rejects.toThrow()
    expect(replies).toEqual([{ type: "session.unsent", tabId, text: "Add tests", images: [image] }])
  }
  expect(repo.git("branch", "--list", "comet/*")).toBe("")
  expect(claude.calls).toEqual([])
})
