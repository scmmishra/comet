import { afterEach, describe, expect, test } from "bun:test"
import { HISTORY_ON_REQUEST, PLAN_MODE, PROJECT_MERGE, PROTOCOL_FEATURES, type CoreMessage, type TabInfo, type ThreadItem } from "@comet/protocol"
import { existsSync, mkdirSync, readdirSync, renameSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { startWireWorld, type WireTestWorld } from "./harness"

let world: WireTestWorld | undefined

afterEach(async () => {
  await world?.stop()
  world = undefined
})

const tab = (overrides: Partial<TabInfo> & Pick<TabInfo, "id" | "project">): TabInfo => ({
  title: "New session",
  terminals: [],
  agent: "codex",
  model: "default",
  permissionMode: "default",
  ...overrides,
})

type Permission = Extract<ThreadItem, { type: "permission" }>
const permission = (items: readonly ThreadItem[], id?: string) => items.find((i): i is Permission => i.type === "permission" && (id === undefined || i.id === id))
const tabsCount = (client: { received: readonly { type: string }[] }) => client.received.filter((m) => m.type === "tabs").length

describe("wire: several clients on one core", () => {
  test("two clients each change another field of one project, in either order, and every client gets both", async () => {
    world = await startWireWorld()
    const [a, b, watching] = [await world.connect(), await world.connect(), await world.connect()], dir = world.repoDir
    expect(a.welcome!.features).toContain(PROJECT_MERGE)
    const named = { client: a, merge: { name: "Web" } }, colored = { client: b, merge: { color: "red" } } as const
    for (const order of [[named, colored], [colored, named]]) {
      await a.request({ type: "settings.update", change: { project: { dir, settings: { name: "Old", color: "blue", icon: "README.md" } } } })
      await Promise.all(order.map(({ client, merge }) => client.request({ type: "settings.update", change: { project: { dir, merge } } })))
      for (const client of [a, b, watching]) await client.waitFor(() => Bun.deepEquals(client.settings?.projects[dir], { name: "Web", color: "red", icon: "README.md" }), 5000, "both changes")
    }
    await b.request({ type: "settings.update", change: { project: { dir, merge: { name: null } } } })
    await watching.waitFor(() => Bun.deepEquals(watching.settings?.projects[dir], { color: "red", icon: "README.md" }), 5000, "the name cleared")
  }, 30_000)

  test("a worktree whose removal outlives the client that asked closes its tab everywhere", async () => {
    world = await startWireWorld()
    const side = join(world.repoDir, "..", "side"), main = tab({ id: "t1", project: world.repoDir }), made = tab({ id: "t2", project: side })
    world.git("worktree", "add", "-q", "-b", "side", side)
    const [phone, mac] = [await world.connect(), await world.connect()]
    phone.send({ type: "tabs.save", tabs: [main, made], active: "t2" })
    await mac.waitFor(() => mac.activeTabId === "t2", 5000, "the tab in the worktree")
    phone.send({ type: "worktree.remove", tabId: "t2", reqId: "r1" })
    phone.close()
    await mac.waitFor(() => mac.tabs.length === 1, 8000, "the tab closed")
    expect(existsSync(side)).toBe(false)
    expect([mac.tabs, mac.activeTabId]).toEqual([[main], "t1"])
    expect(mac.received.some((m) => m.type === "worktree.removed")).toBe(false)
    const back = await world.connect()
    await back.waitFor(() => back.tabs.length > 0, 5000, "the tabs")
    expect(back.tabs).toEqual([main])
    expect(mac.errors).toEqual([])
  }, 30_000)

  test("a core that starts after a crash finishes the removal of a worktree", async () => {
    world = await startWireWorld()
    const side = join(world.repoDir, "..", "side"), removed = join(world.cometHome, "removed-worktrees"), folder = join(removed, crypto.randomUUID())
    world.git("worktree", "add", "-q", "-b", "side", side)
    mkdirSync(folder, { recursive: true })
    writeFileSync(join(folder, "worktree.json"), JSON.stringify({ root: side, main: world.repoDir }))
    renameSync(side, join(folder, "files"))
    await world.restart()
    for (const end = Date.now() + 15_000; readdirSync(removed).length && Date.now() < end; ) await Bun.sleep(50)
    expect(readdirSync(removed)).toEqual([])
    expect(world.git("worktree", "list", "--porcelain")).not.toContain("side")
  }, 30_000)

  test("both clients get the agents, mirror the tabs, and share one permission prompt", async () => {
    world = await startWireWorld()
    const clientA = await world.connect()
    const clientB = await world.connect()
    for (const client of [clientA, clientB]) await client.waitFor(() => client.agents.size > 0 && tabsCount(client) > 0, 8000, "agents and tabs")

    const tabs = [tab({ id: "t1", project: world.repoDir }), tab({ id: "t2", project: world.repoDir })]
    const aTabs = tabsCount(clientA)
    clientA.send({ type: "tabs.save", tabs, active: "t2" })
    await clientB.waitFor(() => clientB.activeTabId === "t2", 8000, "B mirrors the open")
    clientA.send({ type: "tabs.save", tabs, active: "t1" })
    await clientB.waitFor(() => clientB.activeTabId === "t1", 8000, "B mirrors the switch")
    expect(clientB.tabs).toEqual(tabs)
    expect(tabsCount(clientA)).toBe(aTabs)

    clientA.send({ type: "session.send", tabId: "t1", text: "[ask-permission]" })
    const [askedA, askedB] = await Promise.all([clientA, clientB].map((client) =>
      client.waitFor(() => { const p = permission(client.tab("t1").items); return p && !p.answered && p }, 8000, "permission prompt")))
    expect(askedB!.requestId).toBe(askedA!.requestId)

    clientB.send({ type: "permission.answer", tabId: "t1", requestId: askedB!.requestId, answer: "allow" })
    for (const client of [clientA, clientB]) {
      await client.waitFor(() => {
        const view = client.tab("t1")
        return !view.busy && view.items.some((i) => i.type === "text" && i.done && i.text.includes("Decision: accept"))
      }, 8000, "turn completes after B allows")
      expect(permission(client.tab("t1").items, askedA!.id)?.answered).toBe(true)
    }

    clientA.send({ type: "permission.answer", tabId: "t1", requestId: askedA!.requestId, answer: "decline" })
    clientA.send({ type: "agents.get" })
    const agentsSeen = clientA.received.filter((m) => m.type === "agents").length
    await clientA.waitFor(() => clientA.received.filter((m) => m.type === "agents").length > agentsSeen, 8000, "a reply after the late answer")
    expect(clientA.errors).toEqual([])
    expect(clientB.errors).toEqual([])
    expect(clientA.tab("t1").items.some((i) => i.type === "text" && i.text.includes("Decision: decline"))).toBe(false)
    clientA.assertConsistent("t1")
    clientB.assertConsistent("t1")
  }, 30_000)

  test("a client from before plan mode reads Supervised for it, and what it saves takes no thread out of plan mode", async () => {
    world = await startWireWorld()
    const [now, old] = [await world.connect(), await world.connect({ features: PROTOCOL_FEATURES.filter((f) => f !== PLAN_MODE) })]
    const plan = tab({ id: "t1", project: world.repoDir, agent: "claude", permissionMode: "plan" })
    const tabsOf = (client: typeof now) => client.received.flatMap((m) => (m.type === "tabs" ? [m.tabs] : [])).at(-1)
    const modes = (client: typeof now) => tabsOf(client)?.map((t) => [t.title, t.permissionMode])
    now.send({ type: "tabs.save", tabs: [plan], active: "t1" })
    await old.waitFor(() => tabsOf(old)?.length === 1, 5000, "the plan thread")
    expect(modes(old)).toEqual([["New session", "default"]])
    now.send({ type: "settings.update", change: { agent: { id: "claude", defaults: { permissionMode: "plan" } } } })
    await now.waitFor(() => now.settings?.agents.claude.permissionMode === "plan", 5000, "the default")
    await old.waitFor(() => old.received.filter((m) => m.type === "settings").length === 2, 5000, "the old client's settings")
    expect(old.settings?.agents.claude.permissionMode).toBe("default")

    const seen = (title: string) => () => modes(now)?.[0]?.[0] === title
    await old.request({ type: "tabs.save", tabs: [{ ...tabsOf(old)![0]!, title: "Renamed" }], active: "t1" })
    await now.waitFor(seen("Renamed"), 5000, "the rename")
    expect(modes(now)).toEqual([["Renamed", "plan"]])
    await old.request({ type: "tabs.save", tabs: [{ ...plan, title: "Edits", permissionMode: "acceptEdits" }], active: "t1" })
    await now.waitFor(seen("Edits"), 5000, "a mode it knows")
    expect(modes(now)).toEqual([["Edits", "acceptEdits"]])

    now.send({ type: "tabs.save", tabs: [{ ...plan, title: "Plans" }], active: "t1" })
    await old.waitFor(() => modes(old)?.[0]?.[0] === "Plans", 5000, "plan again")
    await now.request({ type: "tabs.save", tabs: [{ ...plan, title: "Supervised", permissionMode: "default" }], active: "t1" })
    await old.waitFor(() => modes(old)?.[0]?.[0] === "Supervised", 5000, "a client that knows plan leaves it")
    expect((await world.connect().then((c) => c.waitFor(() => tabsOf(c), 5000, "the tabs")))[0]!.permissionMode).toBe("default")
  }, 20_000)

  test("a client loads a background thread for itself without moving the other clients' active tab", async () => {
    world = await startWireWorld()
    const mac = await world.connect()
    await mac.waitFor(() => mac.agents.size > 0 && tabsCount(mac) > 0, 8000, "agents and tabs")
    const tabs = [tab({ id: "t1", project: world.repoDir }), tab({ id: "t2", project: world.repoDir })]
    mac.send({ type: "tabs.save", tabs, active: "t2" })
    mac.send({ type: "session.send", tabId: "t2", text: "Hello there" })
    await mac.waitFor(() => mac.tab("t2").items.some((i) => i.type === "text" && i.done && i.text.includes("Reply: Hello there")), 8000, "the turn on t2")
    mac.send({ type: "tabs.save", tabs, active: "t1" })

    const phone = await world.connect()
    await phone.waitFor(() => phone.activeTabId === "t1", 8000, "the phone sees t1 in front")
    expect(phone.welcome?.features).toContain("thread-load")
    const histories = () => phone.received.filter((m) => m.type === "session.history" && m.tabId === "t2").length
    expect(histories()).toBe(0)
    const [macTabs, phoneTabs] = [tabsCount(mac), tabsCount(phone)]

    phone.send({ type: "thread.load", tabId: "t2" })
    await phone.waitFor(() => histories() === 1, 8000, "t2's history on the phone")
    expect(phone.tab("t2").items.some((i) => i.type === "text" && i.text.includes("Reply: Hello there"))).toBe(true)
    phone.send({ type: "agents.get" })
    const agentsSeen = phone.received.filter((m) => m.type === "agents").length
    await phone.waitFor(() => phone.received.filter((m) => m.type === "agents").length > agentsSeen, 8000, "a reply after the load")
    expect([tabsCount(mac), tabsCount(phone)]).toEqual([macTabs, phoneTabs])
    expect(phone.activeTabId).toBe("t1")
    expect(phone.errors).toEqual([])
  }, 30_000)

  test("a client that asks for each thread in pages gets the end first, then the older items, and nothing it did not ask for", async () => {
    world = await startWireWorld()
    const mac = await world.connect()
    await mac.waitFor(() => mac.agents.size > 0 && tabsCount(mac) > 0, 8000, "agents and tabs")
    mac.send({ type: "tabs.save", tabs: [tab({ id: "t1", project: world.repoDir })], active: "t1" })
    for (let n = 1; n <= 12; n++) {
      mac.send({ type: "session.send", tabId: "t1", text: `Message ${n}` })
      await mac.waitFor(() => mac.tab("t1").items.some((i) => i.type === "text" && i.done && i.text.includes(`Reply: Message ${n}`)) && !mac.tab("t1").busy, 8000, `turn ${n}`)
    }

    const phone = await world.connect({ features: [...PROTOCOL_FEATURES, HISTORY_ON_REQUEST] })
    await phone.waitFor(() => tabsCount(phone) > 0, 8000, "the phone's tabs")
    expect(phone.welcome?.features).toContain("thread-pages")
    phone.send({ type: "agents.get" })
    await phone.waitFor(() => phone.received.some((m) => m.type === "agents"), 8000, "a reply after the greeting")
    expect(phone.received.some((m) => m.type === "session.history")).toBe(false)

    phone.send({ type: "thread.load", tabId: "t1", turns: 10 })
    const first = await phone.waitFor(() => phone.received.find((m): m is Extract<CoreMessage, { type: "session.history" }> => m.type === "session.history"), 8000, "the first page")
    expect(first.older).toBeDefined()
    expect(first.items.filter((i) => i.type === "user")).toHaveLength(10)
    expect(first.rows).toEqual(mac.tab("t1").rows)
    let older = first.older
    while (older) {
      const before = older
      phone.send({ type: "thread.older", tabId: "t1", before })
      const page = await phone.waitFor(() => phone.received.find((m): m is Extract<CoreMessage, { type: "session.older" }> => m.type === "session.older" && m.before === before), 8000, "an older page")
      older = page.older
    }
    expect(phone.tab("t1").items).toEqual(mac.tab("t1").items)
    expect(phone.errors).toEqual([])

    phone.send({ type: "thread.older", tabId: "t1", before: "gone", reqId: "req-gone" })
    const error = await phone.waitFor(() => phone.received.find((m) => m.type === "error" && m.reqId === "req-gone"), 8000, "the error for a cursor the core cannot find")
    expect(error).toMatchObject({ type: "error", reqId: "req-gone" })
  }, 60_000)

  test("a thread one client resumes in a new tab reaches the other client's transcript", async () => {
    world = await startWireWorld()
    const clientA = await world.connect()
    const clientB = await world.connect()
    for (const client of [clientA, clientB]) await client.waitFor(() => client.agents.size > 0 && tabsCount(client) > 0, 8000, "agents and tabs")

    const first = tab({ id: "t1", project: world.repoDir })
    clientA.send({ type: "tabs.save", tabs: [first], active: "t1" })
    clientA.send({ type: "session.send", tabId: "t1", text: "Hello again" })
    await clientA.waitFor(() => {
      const view = clientA.tab("t1")
      return !view.busy && view.items.some((i) => i.type === "text" && i.done && i.text.includes("Reply: Hello again"))
    }, 8000, "the first turn")
    const threadId = clientA.tab("t1").sessionId!
    expect(threadId).toBeTruthy()

    const opened = tab({ id: "t2", project: world.repoDir })
    clientA.send({ type: "tabs.save", tabs: [first, opened], active: "t2" })
    await clientB.waitFor(() => clientB.activeTabId === "t2", 8000, "B mirrors the new tab")
    clientA.send({ type: "thread.resume", tabId: "t2", agent: "codex", threadId })
    for (const client of [clientA, clientB]) {
      await client.waitFor(() => client.tab("t2").items.some((i) => i.type === "user" && i.text === "Hello again"), 8000, "the resumed transcript")
    }
    expect(clientA.errors).toEqual([])
    expect(clientB.errors).toEqual([])
  }, 30_000)

  test("a rewind sends the first page to a client that reads in pages, nothing to one that never loaded the thread, and the whole thread to the rest", async () => {
    world = await startWireWorld()
    const mac = await world.connect()
    await mac.waitFor(() => mac.agents.size > 0 && tabsCount(mac) > 0, 8000, "agents and tabs")
    mac.send({ type: "tabs.save", tabs: [tab({ id: "t1", project: world.repoDir })], active: "t1" })
    for (let n = 1; n <= 4; n++) {
      mac.send({ type: "session.send", tabId: "t1", text: `Message ${n}` })
      await mac.waitFor(() => !mac.tab("t1").busy && mac.tab("t1").items.some((i) => i.type === "text" && i.done && i.text.includes(`Reply: Message ${n}`)), 8000, `turn ${n}`)
    }
    const features = [...PROTOCOL_FEATURES, HISTORY_ON_REQUEST]
    const [phone, idle] = [await world.connect({ features }), await world.connect({ features })]
    for (const client of [phone, idle]) await client.waitFor(() => tabsCount(client) > 0, 8000, "the phone's tabs")
    const histories = (client: { received: readonly CoreMessage[] }) => client.received.filter((m): m is Extract<CoreMessage, { type: "session.history" }> => m.type === "session.history")
    const sent = (items: readonly ThreadItem[]) => items.flatMap((i) => (i.type === "user" ? [i.text] : []))
    phone.send({ type: "thread.load", tabId: "t1", turns: 2 })
    await phone.waitFor(() => histories(phone).length === 1, 8000, "the first page")

    const last = mac.tab("t1").items.findLast((i) => i.type === "user")!
    phone.send({ type: "thread.rewind", tabId: "t1", messageId: last.id, restoreFiles: false })
    await Promise.all([phone, mac].map((client) => client.waitFor(() => { const h = histories(client).at(-1); return h && !sent(h.items).includes("Message 4") }, 8000, "the rewound thread")))
    expect(sent(histories(phone)[1]!.items)).toEqual(["Message 2", "Message 3"])
    expect(histories(phone)[1]!.older).toBeDefined()
    expect(phone.rewound).toMatchObject([{ tabId: "t1", messageId: last.id }])
    expect(sent(histories(mac).at(-1)!.items)).toEqual(["Message 1", "Message 2", "Message 3"])
    expect(histories(mac).at(-1)!.older).toBeUndefined()
    idle.send({ type: "agents.get" })
    const seen = idle.received.filter((m) => m.type === "agents").length
    await idle.waitFor(() => idle.received.filter((m) => m.type === "agents").length > seen, 8000, "a reply after the rewind")
    expect(histories(idle)).toEqual([])
    mac.assertConsistent("t1")
    expect([...phone.errors, ...mac.errors, ...idle.errors]).toEqual([])
  }, 60_000)

  test("a deleted thread leaves its tab open, empty and with the title of a new one, on every client", async () => {
    world = await startWireWorld()
    const [mac, phone] = [await world.connect(), await world.connect()]
    for (const client of [mac, phone]) await client.waitFor(() => client.agents.size > 0 && tabsCount(client) > 0, 8000, "agents and tabs")
    mac.send({ type: "tabs.save", tabs: [tab({ id: "t1", project: world.repoDir, title: "Fix the login form" })], active: "t1" })
    mac.send({ type: "session.send", tabId: "t1", text: "Hello" })
    await phone.waitFor(() => !phone.tab("t1").busy && phone.tab("t1").items.some((i) => i.type === "text" && i.done), 8000, "the turn")
    const named = phone.received.findLast((m) => m.type === "thread.session" && m.tabId === "t1") as Extract<CoreMessage, { type: "thread.session" }>
    phone.send({ type: "thread.delete", tabId: "t1", sessionId: "another-thread" })
    await phone.waitFor(() => phone.errors.length > 0, 8000, "the refusal")
    expect(phone.tab("t1").items.length).toBeGreaterThan(0)
    phone.send({ type: "thread.delete", tabId: "t1", sessionId: named.sessionId! })
    for (const client of [mac, phone]) {
      await client.waitFor(() => client.tab("t1").title === "New thread", 8000, "the title of a new thread")
      await client.waitFor(() => client.tab("t1").items.length === 0, 8000, "the empty thread")
    }
    const later = await world.connect()
    await later.waitFor(() => later.tabs.some((t) => t.id === "t1" && t.title === "New thread"), 8000, "the saved title")
  }, 30_000)

  describe("a resume by a client that asks for each history", () => {
    type History = Extract<CoreMessage, { type: "session.history" }>
    const histories = (client: { received: readonly CoreMessage[] }, tabId: string) => client.received.filter((m): m is History => m.type === "session.history" && m.tabId === tabId)
    const settle = async (client: Awaited<ReturnType<WireTestWorld["connect"]>>) => {
      const seen = client.received.filter((m) => m.type === "agents").length
      client.send({ type: "agents.get" })
      await client.waitFor(() => client.received.filter((m) => m.type === "agents").length > seen, 8000, "a reply after the earlier messages")
    }
    const saved = async (turns: number) => {
      world = await startWireWorld()
      const mac = await world.connect()
      await mac.waitFor(() => mac.agents.size > 0 && tabsCount(mac) > 0, 8000, "agents and tabs")
      const first = tab({ id: "t1", project: world.repoDir })
      mac.send({ type: "tabs.save", tabs: [first], active: "t1" })
      for (let n = 1; n <= turns; n++) {
        mac.send({ type: "session.send", tabId: "t1", text: `Message ${n}` })
        await mac.waitFor(() => !mac.tab("t1").busy && mac.tab("t1").items.some((i) => i.type === "text" && i.done && i.text.includes(`Reply: Message ${n}`)), 8000, `turn ${n}`)
      }
      const phone = await world.connect({ features: [...PROTOCOL_FEATURES, HISTORY_ON_REQUEST] })
      await phone.waitFor(() => tabsCount(phone) > 0 && phone.agents.size > 0, 8000, "the phone's tabs")
      return { mac, phone, first, opened: tab({ id: "t2", project: world.repoDir }), threadId: mac.tab("t1").sessionId! }
    }

    test("gets a first page on its load, while a client that does not ask gets the whole thread and keeps its front tab", async () => {
      const { mac, phone, first, opened, threadId } = await saved(3)
      phone.send({ type: "tabs.save", tabs: [first, opened], active: "t1" })
      phone.send({ type: "thread.resume", tabId: "t2", agent: "codex", threadId, reqId: "resume-1" })
      phone.send({ type: "thread.load", tabId: "t2", turns: 1 })
      const page = await phone.waitFor(() => histories(phone, "t2")[0], 8000, "the first page")
      expect(page.older).toBeDefined()
      expect(page.items.filter((i) => i.type === "user")).toHaveLength(1)
      await mac.waitFor(() => histories(mac, "t2").length > 0, 8000, "the whole thread on the Mac")
      expect(histories(mac, "t2")[0]!.items.filter((i) => i.type === "user")).toHaveLength(3)
      expect(histories(mac, "t2")[0]!.older).toBeUndefined()
      await settle(phone)
      expect(histories(phone, "t2")).toHaveLength(1)
      expect(phone.tab("t2").sessionId).toBe(threadId)
      expect(mac.activeTabId).toBe("t1")
      expect([...phone.errors, ...mac.errors]).toEqual([])
    }, 60_000)

    test("answers a load sent before the resume with the resumed thread, and sends the first page again to a client that held the tab", async () => {
      const { mac, phone, first, opened, threadId } = await saved(2)
      const other = await world!.connect({ features: [...PROTOCOL_FEATURES, HISTORY_ON_REQUEST] })
      await other.waitFor(() => tabsCount(other) > 0, 8000, "the other phone's tabs")
      phone.send({ type: "tabs.save", tabs: [first, opened], active: "t1" })
      await other.waitFor(() => other.tabs.some((t) => t.id === "t2"), 8000, "the other phone mirrors the tab")
      other.send({ type: "thread.load", tabId: "t2", turns: 1 })
      phone.send({ type: "thread.load", tabId: "t2", turns: 1 })
      phone.send({ type: "thread.resume", tabId: "t2", agent: "codex", threadId })
      for (const client of [phone, other]) {
        await client.waitFor(() => histories(client, "t2").some((h) => h.items.some((i) => i.type === "user" && i.text === "Message 2")), 8000, "the resumed thread's first page")
        expect(histories(client, "t2").at(-1)!.items.filter((i) => i.type === "user")).toHaveLength(1)
        expect(histories(client, "t2").at(-1)!.older).toBeDefined()
      }
      await mac.waitFor(() => histories(mac, "t2").length > 0, 8000, "the whole thread on the Mac")
      expect([...phone.errors, ...other.errors, ...mac.errors]).toEqual([])
    }, 60_000)

    test("that fails answers the client that sent it, with its reqId, and leaves the tab unloaded for a load that waited", async () => {
      const { mac, phone, first, opened } = await saved(1)
      phone.send({ type: "tabs.save", tabs: [first, opened], active: "t1" })
      phone.send({ type: "thread.resume", tabId: "t2", agent: "codex", threadId: "gone", reqId: "resume-gone" })
      phone.send({ type: "thread.load", tabId: "t2", turns: 1 })
      const error = await phone.waitFor(() => phone.errors.find((e) => e.reqId === "resume-gone"), 8000, "the resume's error")
      expect(error.message).toContain("New session")
      await mac.waitFor(() => histories(mac, "t2").length > 0, 8000, "the Mac leaves its loading state")
      expect(histories(mac, "t2")[0]!.items).toEqual([])
      expect(mac.errors).toEqual([])
      await settle(phone)
      expect(histories(phone, "t2")).toEqual([])
      expect(phone.errors).toHaveLength(1)
    }, 60_000)
  })
})
