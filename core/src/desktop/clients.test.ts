import { afterEach, expect, jest, test } from "bun:test"
import type { CoreMessage, ThreadEvent, ThreadItem, ThreadRow } from "@comet/protocol"
import { CORE_MESSAGES } from "../../../protocol/src/fixtures"
import { DesktopClients } from "./clients"

const socket = () => {
  const got: CoreMessage[] = []
  let rows: ThreadRow[] = []
  return {
    got,
    send: (data: string | Uint8Array) => {
      if (typeof data !== "string") return 1
      const msg = JSON.parse(data) as CoreMessage
      got.push(msg)
      if (msg.type === "session.history" && msg.rows) rows = [...msg.rows]
      else if (msg.type === "session.rows") rows = [...msg.rows]
      else if (msg.type === "session.rows.patch") rows = [...rows.slice(0, msg.from), ...msg.rows]
      return 1
    },
    close: () => {},
    currentRows: () => rows,
  }
}

const user = (id: string): ThreadItem => ({ type: "user", id, text: id })
const text = (id: string): ThreadItem => ({ type: "text", id, text: id, done: true })

afterEach(() => { jest.useRealTimers() })

test("each desktop client gets rows embedded in session.history and incremental patches, isolated per socket", () => {
  const clients = new DesktopClients()
  const [a, b] = [socket(), socket()]
  clients.add(a)
  clients.add(b)
  clients.broadcast({ type: "session.history", tabId: "t", items: [user("u1")] })
  expect(a.got).toHaveLength(1)
  expect(a.got[0]).toMatchObject({ type: "session.history", rows: [{ type: "item", id: "u1" }] })
  expect(b.got[0]).toMatchObject({ type: "session.history", rows: [{ type: "item", id: "u1" }] })

  clients.replyTo(a)({ type: "session.history", tabId: "t", items: [user("u9"), text("x9")] })
  expect(a.currentRows().map((r) => r.id)).toEqual(["u9", "x9"])
  expect(b.currentRows().map((r) => r.id)).toEqual(["u1"])

  clients.broadcast({ type: "session.event", tabId: "t", event: { kind: "item", item: text("x1") } })
  expect(b.got.at(-1)).toEqual({ type: "session.rows.patch", tabId: "t", from: 1, rows: [{ type: "item", id: "x1" }] })
  expect(a.got.at(-1)).toEqual({ type: "session.rows.patch", tabId: "t", from: 2, rows: [{ type: "item", id: "x1" }] })
  expect(b.currentRows().map((row) => row.id)).toEqual(["u1", "x1"])
  expect(a.currentRows().map((row) => row.id)).toEqual(["u9", "x9", "x1"])

  clients.broadcast({ type: "recent", projects: [] })
  expect(a.got.at(-1)).toEqual({ type: "recent", projects: [] })
})

test("a closed tab's thread starts again from nothing", () => {
  const clients = new DesktopClients()
  const a = socket()
  clients.add(a)
  clients.broadcast({ type: "session.history", tabId: "t", items: [user("u1")] })
  clients.forget("t")
  clients.broadcast({ type: "session.event", tabId: "t", event: { kind: "item", item: text("x1") } })
  expect(a.got.at(-1)).toEqual({ type: "session.rows", tabId: "t", rows: [{ type: "item", id: "x1" }] })
})

test("a client from before plan mode never hears of it, in any message, and one that knows it hears everything", () => {
  const clients = new DesktopClients(), [old, now] = [socket(), socket()]
  clients.add(old, { planMode: false })
  clients.add(now)
  const planned = (value: unknown, key = ""): unknown => {
    if (key === "permissionMode") return "plan"
    if (key === "permissionModes") return ["plan", ...(value as string[])]
    if (Array.isArray(value)) return value.map((each) => planned(each))
    return value && typeof value === "object" ? Object.fromEntries(Object.entries(value).map(([name, held]) => [name, planned(held, name)])) : value
  }
  const modes = (value: unknown, key = ""): unknown[] => (key.startsWith("permissionMode") ? [value].flat() : value && typeof value === "object" ? Object.entries(value).flatMap(([name, held]) => modes(held, name)) : [])
  const models = CORE_MESSAGES.flatMap((m) => (m.type === "agents" ? [m.agents[0]!.models] : []))[0]!, tabInfo = CORE_MESSAGES.flatMap((m) => (m.type === "tabs" ? m.tabs : []))[0]!
  const carriers: CoreMessage[] = [{ type: "agent.patch", id: "claude", models }, { type: "tab.reopened", tab: tabInfo, index: 0 }, { type: "project", project: "/p", part: "models", value: { claude: models, codex: null } }]
  for (const message of [...CORE_MESSAGES, ...carriers].map((m) => planned(m) as CoreMessage)) {
    clients.broadcast(message)
    clients.replyTo(old)(message)
  }
  expect(modes(old.got).length).toBeGreaterThan(10)
  expect(modes(old.got)).not.toContain("plan")
  expect(modes(old.got)).toContain("default")
  expect(modes(now.got).filter((mode) => mode === "plan").length).toBeGreaterThan(5)
  const types = (got: readonly CoreMessage[]) => [...new Set(got.map((m) => m.type))]
  expect(types(old.got)).toEqual(types(now.got))
})

const event = (event: ThreadEvent, tabId = "t"): CoreMessage => ({ type: "session.event", tabId, event })
const delta = (delta: string, tabId?: string) => event({ kind: "text.delta", id: "x", delta }, tabId)
const pieces = (got: readonly CoreMessage[], tabId = "t") => got.flatMap((m) => (m.type === "session.event" && m.tabId === tabId && m.event.kind === "text.delta" ? [m.event.delta] : []))

function macAndPhone() {
  jest.useFakeTimers()
  const clients = new DesktopClients(), [mac, phone] = [socket(), socket()]
  clients.add(mac)
  clients.add(phone, { remote: true })
  return { clients, mac, phone }
}

test("a paired device gets a reply at most ten times a second, never later than 100 ms, and the Mac gets each piece at once", () => {
  const { clients, mac, phone } = macAndPhone()
  for (let i = 0; i < 100; i++) {
    clients.broadcast(delta(`${i} `))
    expect(pieces(mac.got).at(-1)).toBe(`${i} `)
    jest.advanceTimersByTime(20)
  }
  jest.advanceTimersByTime(100)
  expect(pieces(phone.got).length).toBeGreaterThan(18)
  expect(pieces(phone.got).length).toBeLessThanOrEqual(21)
  expect(pieces(phone.got).join("")).toBe(pieces(mac.got).join(""))

  clients.broadcast(delta("now"))
  expect(pieces(phone.got).at(-1)).toBe("now")
  clients.broadcast(delta("later"))
  jest.advanceTimersByTime(99)
  expect(pieces(phone.got).at(-1)).toBe("now")
  jest.advanceTimersByTime(1)
  expect(pieces(phone.got).at(-1)).toBe("later")
})

test("any message of a tab first sends the text a paired device waits for, and one of another tab does not", () => {
  const { clients, phone } = macAndPhone()
  const others: readonly ((message: CoreMessage) => void)[] = [clients.broadcast, clients.replyTo(phone), (message) => clients.sendTo([phone], message)]
  for (const [n, send] of others.entries()) {
    clients.broadcast(delta(`${n}a`)); clients.broadcast(delta(`${n}b`))
    send({ type: "tab.title", tabId: "other", title: "O" })
    expect(phone.got.at(-1)).toEqual({ type: "tab.title", tabId: "other", title: "O" })
    expect(pieces(phone.got).join("")).not.toContain(`${n}b`)
    send({ type: "tab.title", tabId: "t", title: "T" })
    expect(phone.got.slice(-2)).toEqual([delta(`${n}b`), { type: "tab.title", tabId: "t", title: "T" }])
    jest.advanceTimersByTime(200)
  }
})

test("a closed tab and a device that left take their held text with them", () => {
  const { clients, phone } = macAndPhone()
  for (const tabId of ["t", "u"]) { clients.broadcast(delta("a", tabId)); clients.broadcast(delta("b", tabId)) }
  clients.forget("t")
  jest.advanceTimersByTime(200)
  expect([pieces(phone.got, "t"), pieces(phone.got, "u")]).toEqual([["a"], ["a", "b"]])
  clients.broadcast(delta("c")); clients.broadcast(delta("d"))
  clients.remove(phone)
  jest.advanceTimersByTime(200)
  expect(pieces(phone.got, "t")).toEqual(["a", "c"])
})
