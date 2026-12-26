import { afterEach, describe, expect, test } from "bun:test"
import { encodePtyInput, PROTOCOL_FEATURES, TERMINAL_SNAPSHOT, type CoreMessage, type TabInfo, type ThreadItem } from "@comet/protocol"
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
type History = Extract<CoreMessage, { type: "session.history" }>
type SessionEvent = Extract<CoreMessage, { type: "session.event" }>

const PROMPT = "[ask-permission]"
const MARKER = "comet-reattach-77"

const openPermission = (items: readonly ThreadItem[]) => items.find((i): i is Permission => i.type === "permission" && !i.answered)
const histories = (received: readonly CoreMessage[], tabId: string) =>
  received.filter((m): m is History => m.type === "session.history" && m.tabId === tabId)
const statusEvents = (received: readonly CoreMessage[], tabId: string) =>
  received.filter((m): m is SessionEvent => m.type === "session.event" && m.tabId === tabId && m.event.kind === "status")
const occurrences = (text: string, needle: string) => text.split(needle).length - 1

describe("wire: a client that reconnects catches up", () => {
  test("a new client sees a turn that is waiting on a permission, answers it, and the turn completes", async () => {
    world = await startWireWorld()
    const clientA = await world.connect()
    await clientA.waitFor(() => clientA.settings !== undefined, 5000, "A greet")

    const t1 = tab({ id: "t1", project: world.repoDir, agent: "codex", permissionMode: "default" })
    clientA.send({ type: "tabs.save", tabs: [t1], active: "t1" })
    clientA.send({ type: "session.send", tabId: "t1", text: PROMPT })

    const askedA = await clientA.waitFor(() => {
      const view = clientA.tab("t1")
      return view.busy && openPermission(view.items)
    }, 8000, "A sees busy and the permission prompt")
    expect(clientA.tab("t1").items.some((i) => i.type === "text" && i.text.includes("Decision:"))).toBe(false)

    clientA.close()
    await clientA.waitFor(() => clientA.closed, 5000, "A closed")

    const clientB = await world.connect()
    await clientB.waitFor(() => clientB.tabs.some((t) => t.id === "t1"), 8000, "B gets the tab")
    expect(clientB.tabs.find((t) => t.id === "t1")).toMatchObject({ id: "t1", agent: "codex", project: world.repoDir })
    expect(clientB.activeTabId).toBe("t1")

    const history = await clientB.waitFor(() => histories(clientB.received, "t1")[0], 8000, "B gets the history")
    const users = history.items.filter((i) => i.type === "user")
    expect(users.map((u) => u.type === "user" && u.text)).toEqual([PROMPT])
    const historyPermission = history.items.find((i): i is Permission => i.type === "permission")
    expect(historyPermission).toBeDefined()
    expect(historyPermission!.answered).toBeFalsy()
    expect(historyPermission!.id).toBe(askedA.id)
    expect(historyPermission!.requestId).toBe(askedA.requestId)
    expect(history.items.some((i) => i.type === "result")).toBe(false)
    expect(new Set(history.items.map((i) => i.id)).size).toBe(history.items.length)
    expect(history.items.findIndex((i) => i.type === "user")).toBeLessThan(history.items.indexOf(historyPermission!))

    await clientB.waitFor(() => clientB.tab("t1").busy, 8000, "B gets busy after the history")
    const historyAt = clientB.received.indexOf(history)
    const busyAfterHistory = statusEvents(clientB.received, "t1").filter((m) => clientB.received.indexOf(m) > historyAt)
    expect(busyAfterHistory.length).toBeGreaterThan(0)
    expect(busyAfterHistory[0]!.event).toEqual({ kind: "status", busy: true, canStop: true })
    expect(statusEvents(clientB.received, "t1").some((m) => m.event.kind === "status" && !m.event.busy)).toBe(false)
    expect(openPermission(clientB.tab("t1").items)?.requestId).toBe(askedA.requestId)
    expect(histories(clientB.received, "t1")).toHaveLength(1)
    clientB.assertConsistent("t1")

    clientB.send({ type: "permission.answer", tabId: "t1", requestId: askedA.requestId, answer: "allow" })
    await clientB.waitFor(() => {
      const view = clientB.tab("t1")
      return !view.busy && view.items.some((i) => i.type === "text" && i.done && i.text.includes("Decision: accept"))
    }, 8000, "turn completes after B allows")

    const view = clientB.tab("t1")
    const answered = view.items.find((i) => i.id === askedA.id)
    expect(answered?.type).toBe("permission")
    expect(answered?.type === "permission" && answered.answered).toBe(true)
    expect(view.items.filter((i) => i.type === "permission")).toHaveLength(1)
    expect(view.items.filter((i) => i.type === "user").map((u) => u.type === "user" && u.text)).toEqual([PROMPT])
    expect(view.items.some((i) => i.type === "text" && i.text.includes("Decision: decline"))).toBe(false)
    expect(clientB.errors).toEqual([])
    clientB.assertConsistent("t1")
  }, 30_000)

  test("a terminal replays its output only to the client that opens it", async () => {
    world = await startWireWorld()
    const clientA = await world.connect()
    await clientA.waitFor(() => clientA.settings !== undefined, 5000, "A greet")

    clientA.send({
      type: "tabs.save",
      tabs: [tab({ id: "t1", project: world.repoDir, terminals: [{ id: "term-1", title: "Terminal" }] })],
      active: "t1",
    })
    await clientA.waitFor(() => clientA.recent.includes(world!.repoDir), 5000, "saved tab")

    clientA.send({ type: "terminal.open", id: "term-1", cols: 80, rows: 24 })
    await Bun.sleep(100)
    clientA.sendBinary(encodePtyInput("term-1", `echo ${MARKER}\r`))
    await clientA.waitFor(() => (clientA.ptyOutput.get("term-1") ?? "").includes(MARKER), 8000, "A sees the echo")

    clientA.close()
    await clientA.waitFor(() => clientA.closed, 5000, "A closed")

    const clientB = await world.connect()
    await clientB.waitFor(() => clientB.tabs.some((t) => t.id === "t1"), 8000, "B gets the tab")
    expect(clientB.tabs.find((t) => t.id === "t1")?.terminals).toEqual([{ id: "term-1", title: "Terminal" }])
    expect(clientB.ptyOutput.get("term-1")).toBeUndefined()

    clientB.send({ type: "terminal.open", id: "term-1", cols: 80, rows: 24 })
    await clientB.waitFor(() => (clientB.ptyOutput.get("term-1") ?? "").includes(MARKER), 8000, "B gets the replay")
    const bAfterReplay = clientB.ptyOutput.get("term-1")!
    expect(occurrences(bAfterReplay, MARKER)).toBeGreaterThanOrEqual(1)

    const clientC = await world.connect()
    await clientC.waitFor(() => clientC.tabs.some((t) => t.id === "t1"), 8000, "C gets the tab")
    expect(clientC.ptyOutput.get("term-1")).toBeUndefined()
    clientC.send({ type: "terminal.open", id: "term-1", cols: 80, rows: 24 })
    await clientC.waitFor(() => (clientC.ptyOutput.get("term-1") ?? "").includes(MARKER), 8000, "C gets the replay")

    // A sync round trip on B: anything the core sent B for C's open lands before this reply.
    clientB.send({ type: "agents.get" })
    const agentsSeen = clientB.received.filter((m) => m.type === "agents").length
    await clientB.waitFor(() => clientB.received.filter((m) => m.type === "agents").length > agentsSeen, 8000, "B round trip")
    await Bun.sleep(200)
    expect(occurrences(clientB.ptyOutput.get("term-1")!, MARKER)).toBe(occurrences(bAfterReplay, MARKER))

    clientC.sendBinary(encodePtyInput("term-1", "echo comet-live-88\r"))
    for (const client of [clientB, clientC]) {
      await client.waitFor(() => (client.ptyOutput.get("term-1") ?? "").includes("comet-live-88"), 8000, "live output reaches both")
    }
    expect(clientB.errors).toEqual([])
    expect(clientC.errors).toEqual([])

    // A client of another Ghostty commit, as during an update, gets the bytes that draw the screen on a blank one.
    const other = await world.connect({ features: [...PROTOCOL_FEATURES, `${TERMINAL_SNAPSHOT}:000000000000`] })
    await other.waitFor(() => other.tabs.some((t) => t.id === "t1"), 8000, "the other client gets the tab")
    other.send({ type: "terminal.open", id: "term-1", cols: 80, rows: 24 })
    await other.waitFor(() => (other.ptyOutput.get("term-1") ?? "").includes("comet-live-88"), 8000, "the other client gets the screen")
    expect(other.ptyOutput.get("term-1")!.startsWith("\x1b[?1049l\x1b[H\x1b[2J\x1b[3J")).toBe(true)
    expect(other.ptyOutput.get("term-1")).toContain(MARKER)
  }, 30_000)

  test("echoes clientId on live user items, queued messages, and session.history after reconnect", async () => {
    world = await startWireWorld()
    const clientA = await world.connect()
    await clientA.waitFor(() => clientA.settings !== undefined, 5000, "A greet")
    expect(clientA.welcome?.features).toContain("send-client-id")

    const t1 = tab({ id: "t1", project: world.repoDir, agent: "codex" })
    clientA.send({ type: "tabs.save", tabs: [t1], active: "t1" })
    clientA.send({ type: "session.send", tabId: "t1", text: "[slow]", clientId: "cid-turn-1" })

    const firstItem = await clientA.waitFor(() =>
      clientA.tab("t1").items.find((i): i is Extract<ThreadItem, { type: "user" }> => i.type === "user" && i.clientId === "cid-turn-1"),
    8000, "live user item echoes clientId")
    expect(firstItem.text).toBe("[slow]")

    clientA.send({ type: "session.send", tabId: "t1", text: "Queued follow-up", followUp: "queue", clientId: "cid-queue-2" })
    const queued = await clientA.waitFor(() =>
      clientA.received.findLast((m) => m.type === "queue" && m.tabId === "t1" && m.messages.some((q) => q.clientId === "cid-queue-2")),
    8000, "queue message echoes clientId")
    expect(queued.type === "queue" && queued.messages).toMatchObject([{ text: "Queued follow-up", clientId: "cid-queue-2" }])

    clientA.close()
    await clientA.waitFor(() => clientA.closed, 5000, "A closed")

    const clientB = await world.connect()
    const history = await clientB.waitFor(() => histories(clientB.received, "t1")[0], 8000, "B gets the history")
    expect(history.items.find((i) => i.type === "user" && i.text === "[slow]")).toMatchObject({ type: "user", clientId: "cid-turn-1" })
  }, 30_000)
})
