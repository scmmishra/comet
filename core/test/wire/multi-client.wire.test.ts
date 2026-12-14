import { afterEach, describe, expect, test } from "bun:test"
import { HISTORY_ON_REQUEST, PROTOCOL_FEATURES, type CoreMessage, type TabInfo, type ThreadItem } from "@comet/protocol"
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
})
