import { expect, test } from "bun:test"
import type { CoreMessage, TabInfo } from "@comet/protocol"
import { existsSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { fakeAgent, gitRepo, tempFolder, until, useTempHome } from "./test-support"
import { Agents } from "./agents/registry"
import { Delegations } from "./delegate/delegations"
import { ToolSessions } from "./tools/sessions"
import { Window } from "./window"
import { capture } from "./checkpoints"
import { samePath } from "./worktrees"

useTempHome()

const tab = (id: string, project: string): TabInfo => ({ id, title: "New session", project, terminals: [], agent: "claude", model: "default", permissionMode: "default" })
const saved = () => JSON.parse(readFileSync(join(process.env.COMET_HOME!, "window.json"), "utf8"))

/** A window whose saved file holds `state`, the messages it sends, and each thread a tab moved to. */
function open(state: object) {
  writeFileSync(join(process.env.COMET_HOME!, "window.json"), JSON.stringify(state))
  const sent: CoreMessage[] = []
  const stale: string[] = []
  const shown: [string, string | undefined][] = []
  const agents = new Agents(() => {}, { compactIdle: () => false })
  const window = new Window({
    broadcast: (message) => sent.push(message),
    agents,
    delegations: new Delegations(agents),
    tools: new ToolSessions(() => "http://127.0.0.1:0/mcp"),
    tabClosed: () => {},
    spaceStale: (project) => stale.push(project),
    turnEnded: () => {},
    threadShown: (tabId, threadKey) => shown.push([tabId, threadKey]),
  })
  return { window, sent, shown, stale }
}

test("refuses to move a tab whose thread has started, and moves one that has not", () => {
  const [one, two] = [tempFolder("one"), tempFolder("two")]
  const { window } = open({ tabs: [tab("started", one), tab("fresh", one)], threads: { started: { sessionId: "s1" } }, recent: [] })
  expect(() => window.save([tab("started", two), tab("fresh", one)], "started")).toThrow("only before its thread starts")
  window.save([tab("started", one), tab("fresh", two)], "fresh")
  expect(saved().tabs.map((found: TabInfo) => found.project)).toEqual([one, two])
})

test("drops a closed tab's thread and remembers the folders tabs open, most recent first", () => {
  const [one, two] = [tempFolder("one"), tempFolder("two")]
  const { window, sent } = open({ tabs: [tab("a", one)], threads: { a: { sessionId: "s1" } }, recent: [one] })
  window.save([tab("b", two)], "b")
  expect(saved().threads).toEqual({})
  expect(sent.at(-1)).toEqual({ type: "recent", projects: [two, one] })
})

test("leaves a deleted folder out of the recent list, and lets an older tab in one still save", async () => {
  const one = tempFolder("one")
  const gone = join(one, "gone")
  const { window, sent } = open({ tabs: [tab("a", gone)], threads: {}, recent: [gone, one] })
  window.save([tab("a", gone), tab("b", one)], "b")
  await window.greet((message) => sent.push(message))
  expect(sent.filter((message) => message.type === "recent").at(-1)).toEqual({ type: "recent", projects: [one] })
})

test("saves the pane widths the app sends, and greets a client with them before the tabs", async () => {
  const { window, sent } = open({ tabs: [], threads: {}, recent: [] })
  window.saveWidths({ sidebar: 280, session: "wide" })
  expect(saved().widths).toEqual({ sidebar: 280 })
  await window.greet((message) => sent.push(message))
  expect(sent.map((message) => message.type)).toEqual(["widths", "recent", "tabs"])
  expect(sent[0]).toEqual({ type: "widths", widths: { sidebar: 280 } })
})

test("greets a client with every tab's session before it reads a transcript", async () => {
  const [one, two] = [tempFolder("one"), tempFolder("two")]
  const { window, sent } = open({ tabs: [tab("a", one), tab("b", two)], threads: { a: { sessionId: "s1" }, b: { sessionId: "s2" } }, recent: [] })
  await window.greet((message) => sent.push(message))
  const order = sent.flatMap((message) => (message.type === "thread.session" || message.type === "session.history" ? [`${message.type} ${message.tabId}`] : []))
  expect(order).toEqual(["thread.session a", "thread.session b", "session.history a", "session.history b"])
})

test("refuses a tab that opens a folder that is not there", () => {
  const { window } = open({ tabs: [], threads: {}, recent: [] })
  expect(() => window.save([tab("a", "/no/such/folder")], "a")).toThrow("not a folder")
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
  window.save([tab("a", one), tab("c", gone)], "a")
  window.save([tab("a", one)], "a")
  expect(saved().threads.b).toBeUndefined()

  const replies: CoreMessage[] = []
  // The tab closed last sits in a folder that is gone, so the one before it comes back.
  await window.reopenTab((message) => replies.push(message))
  expect(replies).toEqual([{ type: "tab.reopened", tab: { ...tab("b", one), terminals: [] }, index: 1 }])
  expect(saved().threads.b).toEqual({ threadStart: "abc", key: "conv-1" })
  expect(saved().layouts.b).toEqual({ sidebar: "support.inbox", panels: [], hiddenCards: [] })
  expect(saved().closed).toEqual([])

  const none: CoreMessage[] = []
  await window.reopenTab((message) => none.push(message))
  expect(none).toEqual([])
})

test("switches a tab's project back to the branch its thread last ran on, and says when it cannot", async () => {
  const repo = gitRepo({ "a.ts": "one\n" })
  repo.git("checkout", "-q", "-b", "feature")
  const { window, sent } = open({ tabs: [tab("a", repo.dir)], threads: { a: { branch: "main" } }, recent: [] })
  expect(await window.restoreBranch("a")).toBe(repo.dir)
  expect(repo.git("branch", "--show-current")).toBe("main")

  // A new thread on the tab has no branch, and the tab hears so.
  window.clearThread("a")
  expect(sent).toContainEqual({ type: "thread.branch", tabId: "a" })
  await expect(window.restoreBranch("a")).rejects.toThrow("no branch")
})

test("keeps a plugin thread's queue with the thread when the tab switches to another key, and brings it back", async () => {
  const project = tempFolder("plugin")
  const queued = { id: "m1", text: "Then check the refund" }
  // A paused queue stays put, so coming back shows it without sending.
  const { window, sent } = open({ tabs: [tab("a", project)], threads: { a: { key: "conv-1", queue: [queued], queueHeld: true } }, recent: [] })

  await window.openKey("a", { key: "conv-2" })
  expect(sent).toContainEqual({ type: "queue", tabId: "a", messages: [], held: false })
  expect(saved().keyed[`${project}\nconv-1`]).toEqual({ key: "conv-1", queue: [queued], queueHeld: true })

  sent.length = 0
  await window.openKey("a", { key: "conv-1" })
  expect(sent).toContainEqual({ type: "queue", tabId: "a", messages: [queued], held: true })
  expect(saved().threads.a).toEqual({ key: "conv-1", queue: [queued], queueHeld: true })
  expect(saved().keyed).toEqual({ [`${project}\nconv-2`]: { key: "conv-2" } })
})

test("tells plugins when a tab moves to another key, and not when it opens the key it shows", async () => {
  const project = tempFolder("plugin")
  const { window, shown } = open({ tabs: [tab("a", project)], threads: { a: { key: "inbox.conv-1" } }, recent: [] })
  expect(window.threadKeyOf("a")).toBe("inbox.conv-1")

  await window.openKey("a", { key: "inbox.conv-1" })
  expect(shown).toEqual([])
  await window.openKey("a", { key: "inbox.conv-2" })
  expect(shown).toEqual([["a", "inbox.conv-2"]])
  expect(window.threadKeyOf("a")).toBe("inbox.conv-2")
})

test("starts a plugin's new thread with its prompt, and leaves a thread it already started alone", async () => {
  const project = tempFolder("plugin-prompt")
  const { window, claude } = openWithAgents({ tabs: [tab("a", project)], threads: { a: {} }, keyed: { [`${project}\nconv-2`]: { key: "conv-2", sessionId: "c2", agent: "claude" } }, recent: [] })
  await window.openKey("a", { key: "conv-1", prompt: "Draft a reply" })
  expect(claude.calls).toEqual(["send Draft a reply"])
  await window.openKey("a", { key: "conv-2", prompt: "Draft a reply" })
  expect(claude.calls).toEqual(["send Draft a reply"])
})

test("keeps a closed tab's plugin thread under its key, and gives it back when the tab reopens", async () => {
  const project = tempFolder("plugin-close")
  const { window } = open({ tabs: [tab("a", project), tab("b", project)], threads: { a: { key: "conv-1", sessionId: "s1" } }, recent: [] })
  window.save([tab("b", project)], "b")
  expect(saved().keyed[`${project}\nconv-1`]).toEqual({ key: "conv-1", sessionId: "s1" })
  await window.reopenTab(() => {})
  expect(saved().keyed).toEqual({})
  expect(saved().threads.a).toEqual({ key: "conv-1", sessionId: "s1" })
})

test("refuses to rename, fork or delete a thread that has not started", async () => {
  const project = tempFolder("fresh")
  const { window } = open({ tabs: [tab("a", project)], threads: {}, recent: [] })
  await expect(window.renameThread("a", "Name")).rejects.toThrow("not started")
  await expect(window.forkThread("a", () => {})).rejects.toThrow("not started")
  await expect(window.deleteThread("a")).rejects.toThrow("not started")
})

/** A window over fake agents: Claude with every thread feature, and a Codex that can only run turns. */
function openWithAgents(state: object) {
  const claude = fakeAgent("claude", ["steer", "rewind", "restore-files", "fork", "rename", "delete"], [{ id: "c1", title: "Older", updatedAt: 1 }])
  const codex = fakeAgent("codex", [], [{ id: "x1", title: "Newer", updatedAt: 2 }])
  writeFileSync(join(process.env.COMET_HOME!, "window.json"), JSON.stringify(state))
  const sent: CoreMessage[] = []
  const stale: string[] = []
  const ended: [string, string, string][] = []
  const agents = new Agents(() => {}, { compactIdle: () => false }, { claude: claude.make, codex: codex.make })
  const window = new Window({
    broadcast: (message) => sent.push(message),
    agents,
    delegations: new Delegations(agents),
    tools: new ToolSessions(() => "http://127.0.0.1:0/mcp"),
    tabClosed: () => {},
    spaceStale: (project) => stale.push(project),
    turnEnded: (tabId, threadKey, outcome) => ended.push([tabId, threadKey, outcome]),
    threadShown: () => {},
  })
  return { window, sent, ended, stale, claude, codex }
}

test("a session the agent lost is dropped with its rewind, so a restart does not resume it", async () => {
  const project = tempFolder("lost")
  const { window, sent, claude } = openWithAgents({ tabs: [tab("a", project)], threads: { a: { sessionId: "gone", agent: "claude", rewind: { at: "m1", from: "m2" } } }, recent: [] })
  await window.send("a", "hello")
  claude.sessions[0]!.options.onSessionLost!()
  expect(saved().threads.a).toEqual({ agent: "claude" })
  expect(sent).toContainEqual({ type: "thread.session", tabId: "a" })
})

test("runs a tab on the agent it names, and its thread stays on the agent that started it", async () => {
  const project = tempFolder("agents")
  const { window, sent, claude, codex } = openWithAgents({ tabs: [{ ...tab("a", project), agent: "codex" }], threads: {}, recent: [] })
  await window.send("a", "hello")
  expect(codex.calls).toEqual(["send hello"])
  expect(claude.calls).toEqual([])
  expect(saved().threads.a).toMatchObject({ sessionId: "codex-session", agent: "codex" })
  expect(sent).toContainEqual({ type: "thread.session", tabId: "a", sessionId: "codex-session", agent: "codex" })
  // The app may still name another agent for the tab. The thread's own agent answers.
  window.save([tab("a", project)], "a")
  await window.send("a", "again")
  expect(codex.calls).toContain("send again")
  expect(claude.calls).toEqual([])
})

test("a tab that changes its agent before its thread starts opens its session on the new one", async () => {
  const project = tempFolder("agents")
  const { window, claude, codex } = openWithAgents({ tabs: [tab("a", project)], threads: {}, recent: [] })
  window.save([{ ...tab("a", project), agent: "codex" }], "a")
  await window.send("a", "hello")
  expect(codex.calls).toEqual(["send hello"])
  expect(claude.calls).toEqual([])
})

test("a message sent mid-turn steers an agent that takes one, and queues for an agent that does not", async () => {
  const project = tempFolder("agents")
  const { window, claude, codex } = openWithAgents({ tabs: [tab("a", project), { ...tab("b", project), agent: "codex" }], threads: {}, recent: [] })
  await window.send("a", "one")
  await window.send("a", "two", [], "steer")
  expect(claude.calls).toEqual(["send one", "steer two"])
  await window.send("b", "one")
  await window.send("b", "two", [], "steer")
  expect(codex.calls).toEqual(["send one"])
  expect(saved().threads.b.queue).toMatchObject([{ text: "two" }])
})

test("lists a project's threads across agents, newest first, each with its agent and the tab that shows it", async () => {
  const project = tempFolder("agents")
  const { window } = openWithAgents({ tabs: [{ ...tab("a", project), agent: "codex" }], threads: { a: { sessionId: "x1", agent: "codex" } }, recent: [] })
  expect(await window.recentThreads(project)).toEqual([
    { id: "x1", title: "Newer", updatedAt: 2, agent: "codex", tabId: "a", project },
    { id: "c1", title: "Older", updatedAt: 1, agent: "claude", project },
  ])
})

test("resumes a past thread on the agent it ran on, and reads its history from that agent", async () => {
  const project = tempFolder("agents")
  const { window } = openWithAgents({ tabs: [tab("a", project)], threads: {}, recent: [] })
  const replies: CoreMessage[] = []
  await window.resume("a", "codex", "x1", (message) => replies.push(message))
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
  const greeted = window.greet((message) => replies.push(message))
  // A turn ends while a long transcript is still being read.
  await window.send("a", "Go on")
  claude.sessions[0]!.emit({ kind: "context", reading })
  release()
  await greeted
  expect(replies.find((message) => message.type === "session.history")).toMatchObject({ context: reading })
})

test("shows a plugin thread that comes back with the reading it kept, so its ring shows", async () => {
  const project = tempFolder("agents")
  const keyed = { [`${project}\nconv-2`]: { key: "conv-2", sessionId: "c1", agent: "claude", context: reading } }
  const { window, sent } = openWithAgents({ tabs: [tab("a", project)], threads: { a: { key: "conv-1" } }, keyed, recent: [] })
  await window.openKey("a", { key: "conv-2" })
  expect(sent.find((message) => message.type === "session.history")).toEqual({ type: "session.history", tabId: "a", items: [{ type: "user", id: "c1-u1", text: "From claude" }], context: reading })
})

test("refuses what a thread's agent cannot do, and says which agent", async () => {
  const project = tempFolder("agents")
  const { window, codex } = openWithAgents({ tabs: [{ ...tab("a", project), agent: "codex" }], threads: { a: { sessionId: "x1", agent: "codex" } }, recent: [] })
  await expect(window.renameThread("a", "Name")).rejects.toThrow("Fake codex cannot rename a thread.")
  await expect(window.forkThread("a", () => {})).rejects.toThrow("Fake codex cannot fork a thread.")
  await expect(window.deleteThread("a")).rejects.toThrow("Fake codex cannot delete a thread.")
  await expect(window.rewindThread("a", "u1", false)).rejects.toThrow("Fake codex cannot rewind a thread.")
  expect(codex.calls).toEqual([])
})

test("rewinds through the thread's agent, restoring files first when asked, and keeps a transcript the agent already cut", async () => {
  const project = tempFolder("agents")
  const { window, claude, sent } = openWithAgents({ tabs: [tab("a", project)], threads: { a: { sessionId: "c1", agent: "claude", context: reading } }, recent: [] })
  await window.rewindThread("a", "u1", true)
  // The thread keeps its reading until the next reply, so the ring stays.
  expect(sent.find((message) => message.type === "session.history")).toMatchObject({ context: reading })
  expect(claude.calls).toEqual(["restore u1", "close", "rewind c1 u1"])
  expect(saved().threads.a).toMatchObject({ sessionId: "c1", agent: "claude" })
  expect(saved().threads.a.rewind).toBeUndefined()
})

test("renames a thread through its agent, and tells the app the tab's new title", async () => {
  const project = tempFolder("agents")
  const { window, sent, claude } = openWithAgents({ tabs: [tab("a", project)], threads: { a: { sessionId: "c1", agent: "claude" } }, recent: [] })
  await window.renameThread("a", "  Login fix ")
  expect(claude.calls).toEqual(["rename c1 Login fix"])
  expect(sent).toContainEqual({ type: "tab.title", tabId: "a", title: "Login fix" })
  await expect(window.renameThread("a", " ")).rejects.toThrow("needs a name")
  expect(claude.calls).toEqual(["rename c1 Login fix"])
})

test("a session the agent renamed itself names its tab, without a rename back to the agent", async () => {
  const project = tempFolder("agents")
  const { window, sent, claude } = openWithAgents({ tabs: [tab("a", project)], threads: { a: { sessionId: "c1", agent: "claude" } }, recent: [] })
  await window.send("a", "/rename Probe title")
  claude.sessions.at(-1)!.options.onRenamed!("Probe title")
  expect(sent).toContainEqual({ type: "tab.title", tabId: "a", title: "Probe title" })
  expect(claude.calls).toEqual(["send /rename Probe title"])
})

test("forks a thread under the tab's name, from a message when given, and answers with the copy", async () => {
  const project = tempFolder("agents")
  const { window, claude } = openWithAgents({ tabs: [{ ...tab("a", project), title: "Fix the login form" }], threads: { a: { sessionId: "c1", agent: "claude" } }, recent: [] })
  const replies: CoreMessage[] = []
  await window.forkThread("a", (message) => replies.push(message))
  await window.forkThread("a", (message) => replies.push(message), "u1")
  expect(claude.calls).toEqual(["fork c1", "fork c1 u1"])
  expect(replies[0]).toEqual({ type: "thread.forked", tabId: "a", agent: "claude", threadId: "c1-fork", title: "Fix the login form (fork)" })
})

test("deletes a thread through its agent, and starts the tab afresh", async () => {
  const project = tempFolder("agents")
  const { window, sent, claude } = openWithAgents({ tabs: [tab("a", project)], threads: { a: { sessionId: "c1", agent: "claude" } }, recent: [] })
  await window.deleteThread("a")
  expect(claude.calls).toEqual(["delete c1"])
  expect(saved().threads.a).toEqual({})
  expect(sent).toContainEqual({ type: "thread.session", tabId: "a" })
  expect(sent).toContainEqual({ type: "session.history", tabId: "a", items: [] })
})

test("a rewind the agent resumes before hides the rewound messages, and the next session resumes there until its turn ends", async () => {
  const project = tempFolder("agents")
  const { window, sent, claude } = openWithAgents({ tabs: [tab("a", project)], threads: { a: { sessionId: "c1", agent: "claude" } }, recent: [] })
  claude.rewound = { empty: false, resumeAt: "a0" }
  // The fake's history holds one message, c1-u1, so a rewind to it leaves the thread empty.
  await window.rewindThread("a", "c1-u1", false)
  expect(saved().threads.a.rewind).toEqual({ at: "a0", from: "c1-u1" })
  expect(sent.findLast((message) => message.type === "session.history")).toEqual({ type: "session.history", tabId: "a", items: [] })
  await window.send("a", "Try again")
  const { options } = claude.sessions.at(-1)!
  expect(options).toMatchObject({ resume: "c1", resumeAt: "a0" })
  options.onResumedAt!()
  expect(saved().threads.a.rewind).toBeUndefined()
})

test("a rewind to the first message leaves the tab to start a new session", async () => {
  const project = tempFolder("agents")
  const { window, sent, claude } = openWithAgents({ tabs: [tab("a", project)], threads: { a: { sessionId: "c1", agent: "claude" } }, recent: [] })
  claude.rewound = { empty: true }
  await window.rewindThread("a", "c1-u1", false)
  expect(saved().threads.a.sessionId).toBeUndefined()
  expect(sent).toContainEqual({ type: "thread.session", tabId: "a" })
  expect(sent).toContainEqual({ type: "session.history", tabId: "a", items: [] })
})

const codexTab = (id: string, project: string): TabInfo => ({ ...tab(id, project), agent: "codex" })

test("sends the next queued message once the turn ends", async () => {
  const project = tempFolder("queue")
  const { window, codex } = openWithAgents({ tabs: [codexTab("a", project)], threads: {}, recent: [] })
  await window.send("a", "one")
  await window.send("a", "two")
  await window.send("a", "three")
  codex.sessions[0]!.finish()
  await until(() => codex.calls.includes("send two"))
  expect(codex.calls).toEqual(["send one", "send two"])
  expect(saved().threads.a.queue).toMatchObject([{ text: "three" }])
})

test("puts the messages a turn ended without first in the queue, and holds it after a failure", async () => {
  const project = tempFolder("queue")
  const { window, sent, codex } = openWithAgents({ tabs: [codexTab("a", project)], threads: {}, recent: [] })
  await window.send("a", "one")
  await window.send("a", "two")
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
  await window.send("a", "one")
  await window.send("a", "two")
  window.forceStop("a")
  expect(codex.calls).toEqual(["send one", "forceStop", "close"])
  expect(saved().threads.a).toMatchObject({ queue: [{ id: "steer" }, { text: "two" }], queueHeld: true })
  await Bun.sleep(10)
  expect(codex.calls).toEqual(["send one", "forceStop", "close"])
  window.resumeQueue("a")
  await until(() => codex.calls.includes("send Also check the tests"))
})

test("holds the queue after a stop or an error, until it is resumed", async () => {
  const project = tempFolder("queue")
  const { window, sent, codex } = openWithAgents({ tabs: [codexTab("a", project), codexTab("b", project)], threads: {}, recent: [] })
  await window.send("a", "one")
  await window.send("a", "two")
  await window.interrupt("a")
  await until(() => !!saved().threads.a.queueHeld)
  expect(sent).toContainEqual({ type: "queue", tabId: "a", messages: [expect.objectContaining({ text: "two" })], held: true })
  expect(codex.calls).not.toContain("send two")
  window.resumeQueue("a")
  await until(() => codex.calls.includes("send two"))
  expect(saved().threads.a.queue).toEqual([])

  await window.send("b", "one")
  await window.send("b", "two")
  const session = codex.sessions.at(-1)!
  session.emit({ kind: "item", item: { type: "error", id: "e1", message: "lost" } })
  session.emit({ kind: "status", busy: false })
  await until(() => !!saved().threads.b.queueHeld)
  expect(saved().threads.b.queue).toMatchObject([{ text: "two" }])
})

test("sends a queued message into the running turn when asked, and keeps it queued for an agent that takes none", async () => {
  const project = tempFolder("queue")
  const { window, claude, codex } = openWithAgents({ tabs: [tab("a", project), codexTab("b", project)], threads: {}, recent: [] })
  await window.send("a", "one")
  await window.send("a", "/compact")
  await window.sendQueued("a", saved().threads.a.queue[0].id)
  expect(claude.calls).toEqual(["send one", "steer /compact"])
  expect(saved().threads.a.queue).toEqual([])

  await window.send("b", "one")
  await window.send("b", "two")
  await window.sendQueued("b", saved().threads.b.queue[0].id)
  expect(codex.calls).toEqual(["send one"])
  expect(saved().threads.b.queue).toMatchObject([{ text: "two" }])
})

test("tells the plugin how each turn of its thread ended", async () => {
  const project = tempFolder("outcome")
  const { window, ended, codex } = openWithAgents({ tabs: [codexTab("a", project)], threads: {}, recent: [] })
  await window.openKey("a", { key: "inbox.conv-1", prompt: "Draft a reply" })
  codex.sessions[0]!.finish()
  expect(ended).toEqual([["a", "inbox.conv-1", "done"]])
  await window.send("a", "again")
  await window.interrupt("a")
  expect(ended.at(-1)).toEqual(["a", "inbox.conv-1", "interrupted"])
  await window.send("a", "once more")
  codex.sessions[0]!.emit({ kind: "status", busy: false })
  expect(ended.at(-1)).toEqual(["a", "inbox.conv-1", "error"])
})

test("a turn goes on while its thread is away, and its session closes once the turn ends there", async () => {
  const project = tempFolder("parked")
  const { window, sent, ended, codex } = openWithAgents({ tabs: [codexTab("a", project)], threads: {}, recent: [] })
  await window.openKey("a", { key: "inbox.conv-1", prompt: "Draft a reply" })
  await window.openKey("a", { key: "inbox.conv-2" })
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
  await window.openKey("a", { key: "inbox.conv-1", prompt: "Draft a reply" })
  await window.openKey("a", { key: "inbox.conv-2" })
  sent.length = 0
  await window.openKey("a", { key: "inbox.conv-1" })
  expect(sent).toContainEqual({ type: "session.event", tabId: "a", event: { kind: "status", busy: true } })
  codex.sessions[0]!.finish()
  expect(codex.calls).toEqual(["send Draft a reply"])
  expect(sent).toContainEqual({ type: "session.event", tabId: "a", event: { kind: "status", busy: false } })
})

test("lists the files a turn changed under its answer, and again when the thread is read back", async () => {
  const repo = gitRepo({ "a.txt": "one\n" })
  const { window, sent, codex } = openWithAgents({ tabs: [codexTab("a", repo.dir)], threads: {}, recent: [] })
  await window.send("a", "Change it")
  repo.write("a.txt", "two\n")
  codex.sessions[0]!.finish()
  const changes = () => sent.flatMap((message) => (message.type === "session.event" && message.event.kind === "item" && message.event.item.type === "changes" ? [message.event.item] : []))
  await until(() => changes().length > 0)
  expect(changes()).toMatchObject([{ id: "changes:u1", files: [{ path: "a.txt" }] }])
  expect(await window.review("a", "turn")).toMatchObject([{ path: "a.txt" }])
  expect(saved().threads.a.turnChanges.u1).toMatchObject([{ path: "a.txt" }])
})

test("stopping the window closes the sessions that run while their thread is away", async () => {
  const project = tempFolder("parked")
  const { window, codex } = openWithAgents({ tabs: [codexTab("a", project)], threads: {}, recent: [] })
  await window.openKey("a", { key: "inbox.conv-1", prompt: "Draft a reply" })
  await window.openKey("a", { key: "inbox.conv-2" })
  window.stop()
  expect(codex.calls).toEqual(["send Draft a reply", "close"])
})

test("Review says why it could not read a thread's changes, and shows none for a folder that is not a Git repo", async () => {
  const repo = gitRepo({ "a.txt": "one\n" })
  const missing = "0123456789abcdef0123456789abcdef01234567"
  const { window } = openWithAgents({ tabs: [codexTab("a", repo.dir), codexTab("b", tempFolder("plain"))], threads: { a: { turnFrom: missing, turnTo: missing } }, recent: [] })
  await expect(window.review("a", "turn")).rejects.toThrow("Review could not read the changes. git ")
  expect(await window.review("b", "git")).toEqual([])
})

test("keeps the checkpoints of a plugin's thread that no tab shows", async () => {
  const repo = gitRepo({ "a.txt": "one\n" })
  const kept = (await capture(repo.dir))!
  repo.write("a.txt", "two\n")
  const dropped = (await capture(repo.dir))!
  openWithAgents({ tabs: [codexTab("a", repo.dir)], threads: {}, keyed: { [`${repo.dir}\ninbox.conv-1`]: { key: "inbox.conv-1", turnTo: kept } }, recent: [] })
  const refs = () => repo.git("for-each-ref", "--format=%(refname:lstrip=-1)", "refs/comet/")
  await until(() => !refs().includes(dropped))
  expect(refs()).toBe(kept)
})

test("a turn's end asks for the project's Space card again, as the turn may have switched branch or changed files", async () => {
  const project = tempFolder("space")
  const { window, stale, codex } = openWithAgents({ tabs: [codexTab("a", project)], threads: {}, recent: [] })
  await window.send("a", "one")
  expect(stale).toEqual([])
  codex.sessions[0]!.finish()
  expect(stale).toEqual([project])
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
  const window = new Window({ broadcast: (message) => sent.push(message), agents, delegations: new Delegations(agents), tools, tabClosed: () => {}, spaceStale: () => {}, turnEnded: () => {}, threadShown: () => {} })
  const moved = () => sent.find((message): message is Extract<CoreMessage, { type: "tab.moved" }> => message.type === "tab.moved")
  return { repo, worktree, agent, window, sent, tools, moved, tabIn }
}

test("moves a thread into the worktree its agent entered once its turn ends, and resumes it there", async () => {
  const { repo, worktree, agent, window, moved, tabIn } = openInRepo()
  await window.send("a", "Work in a worktree")
  agent.sessions[0]!.options.onMoved!(worktree)
  expect(moved()).toBeUndefined()
  agent.sessions[0]!.finish()
  await until(() => !!moved())
  expect(moved()!.project).toBe(worktree)
  // The app has not moved the tab yet, so an older save still names the old folder.
  window.save([tabIn(repo.dir)], "a")
  expect(() => window.save([tabIn(join(repo.dir, ".."))], "a")).toThrow("only before its thread starts")
  window.save([tabIn(worktree)], "a")
  expect(agent.calls).toContain("close")
  expect(saved().threads.a).toMatchObject({ sessionId: "claude-session", branch: "side", movedAt: "u1" })
  expect(saved().moved).toEqual({ "claude\nclaude-session": worktree })
  await window.send("a", "Go on")
  expect(agent.sessions[1]!.dir).toBe(worktree)
  expect(agent.sessions[1]!.options.resume).toBe("claude-session")
})

test("offers Comet's move tool to an agent whose threads can move, and moves its thread after the turn", async () => {
  const { worktree, agent, window, tools: sessions, moved } = openInRepo()
  await window.send("a", "Work in a worktree")
  const tools = sessions.toolsFor(agent.sessions[0]!.options.tools!.authorization)!
  expect(tools.tools.map((tool) => tool.name)).toContain("move_to_worktree")
  expect(agent.sessions[0]!.options.tools!.instructions).toContain("move_to_worktree")
  expect(tools.call("move_to_worktree", { path: tempFolder("elsewhere") }, new AbortController().signal)).rejects.toThrow("not a checkout")
  expect((await tools.call("move_to_worktree", { path: worktree }, new AbortController().signal)).text).toContain(worktree)
  agent.sessions[0]!.finish()
  await until(() => !!moved())
  expect(moved()!.project).toBe(worktree)
})

test("gives Comet's move tool only to an agent whose threads can move, and its show tool only to one whose threads draw it", async () => {
  const { agent, window, tools } = openInRepo([], false)
  await window.send("a", "Hi")
  expect(tools.toolsFor(agent.sessions[0]!.options.tools!.authorization)!.tools.map((tool) => tool.name)).toEqual(["list_agents", "delegate", "open_file", "open_diff"])
})

test("opens a file or a diff in the view pane of the agent's own tab, while its thread is on show there", async () => {
  const { repo, agent, window, tools: sessions, sent } = openInRepo()
  await window.send("a", "Show me a.txt")
  const tools = sessions.toolsFor(agent.sessions[0]!.options.tools!.authorization)!
  const signal = new AbortController().signal
  const last = (type: string) => sent.findLast((message) => message.type === type)

  await tools.call("open_file", { path: "a.txt", line: 2 }, signal)
  expect(last("file.show")).toEqual({ type: "file.show", tabId: "a", path: join(repo.dir, "a.txt"), line: 2 })
  expect(tools.call("open_file", { path: "b.txt" }, signal)).rejects.toThrow("No file is at b.txt.")

  expect(tools.call("open_diff", {}, signal)).rejects.toThrow("There are no uncommitted changes, as they are now.")
  writeFileSync(join(repo.dir, "a.txt"), "two\n")
  await tools.call("open_diff", { path: join(repo.dir, "a.txt") }, signal)
  expect(last("review.show")).toEqual({ type: "review.show", tabId: "a", scope: "git", path: "a.txt" })
  expect(tools.call("open_diff", { path: "b.txt" }, signal)).rejects.toThrow("b.txt is not among the uncommitted changes, as they are now. Those are, from the repo's root: a.txt.")
  expect(tools.call("open_diff", { scope: "everything" }, signal)).rejects.toThrow("`scope` is one of: thread, git, branch, turn.")

  // A cleared thread's session no longer speaks for the tab.
  window.clearThread("a")
  expect(tools.call("open_file", { path: "a.txt" }, signal)).rejects.toThrow("no longer on show in its tab")
})

test("finds a changed file for a project in a folder of its repo, which Review lists from the repo's root", async () => {
  const repo = gitRepo({ "app/src/a.ts": "one\n" })
  const project = join(repo.dir, "app")
  writeFileSync(join(process.env.COMET_HOME!, "window.json"), JSON.stringify({ tabs: [tab("a", project)], threads: {}, recent: [] }))
  const sent: CoreMessage[] = []
  const agent = fakeAgent("claude")
  const agents = new Agents(() => {}, { compactIdle: () => false }, { claude: agent.make })
  const sessions = new ToolSessions(() => "http://127.0.0.1:0/mcp")
  const window = new Window({ broadcast: (message) => sent.push(message), agents, delegations: new Delegations(agents), tools: sessions, tabClosed: () => {}, spaceStale: () => {}, turnEnded: () => {}, threadShown: () => {} })
  await window.send("a", "Show me the diff")
  const tools = sessions.toolsFor(agent.sessions[0]!.options.tools!.authorization)!
  writeFileSync(join(project, "src/a.ts"), "two\n")
  const signal = new AbortController().signal
  for (const path of ["src/a.ts", join(project, "src/a.ts"), "app/src/a.ts"]) {
    await tools.call("open_diff", { path }, signal)
    expect(sent.findLast((message) => message.type === "review.show")).toEqual({ type: "review.show", tabId: "a", scope: "git", path: "app/src/a.ts" })
  }
})

test("lists a repo's threads from every checkout, each in the folder it runs in now", async () => {
  const { repo, worktree, agent, window, moved, tabIn } = openInRepo([{ id: "claude-session", title: "Here", updatedAt: 1 }])
  const [before] = await window.recentThreads(worktree)
  expect(samePath(before!.project, repo.dir)).toBe(true)
  await window.send("a", "Work in a worktree")
  agent.sessions[0]!.options.onMoved!(worktree)
  agent.sessions[0]!.finish()
  await until(() => !!moved())
  window.save([tabIn(worktree)], "a")
  expect(await window.recentThreads(repo.dir)).toMatchObject([{ id: "claude-session", project: worktree, tabId: "a" }])
})

test("refuses a rewind to the message whose turn moved the thread, or to one before it", async () => {
  const project = tempFolder("moved")
  const { window } = openWithAgents({ tabs: [tab("a", project)], threads: { a: { sessionId: "s", agent: "claude", movedAt: "s-u1" } }, recent: [] })
  expect(window.rewindThread("a", "s-u1", false)).rejects.toThrow("moved into this worktree")
})

test("removes the worktree a tab works in, once no other tab works there", async () => {
  const { repo, window, tabIn } = openInRepo()
  const made = join(tempFolder("made"), "made")
  repo.git("worktree", "add", "-q", "-b", "made", made)
  window.save([tabIn(made), { ...tabIn(made), id: "b" }], "a")
  // The repo shows once among the recent folders, by its main checkout.
  expect(samePath(saved().recent[0], repo.dir)).toBe(true)
  expect(window.removeWorktree("a")).rejects.toThrow("other tabs")
  window.save([tabIn(made)], "a")
  await window.removeWorktree("a")
  expect(existsSync(made)).toBe(false)
  window.save([tabIn(repo.dir)], "a")
  expect(window.removeWorktree("a")).rejects.toThrow("main checkout")
})
