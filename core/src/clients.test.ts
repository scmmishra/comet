import { expect, test } from "bun:test"
import type { CoreMessage, ThreadItem } from "@comet/protocol"
import { Clients } from "./clients"

/** A client that keeps what it was sent. */
const socket = () => {
  const got: CoreMessage[] = []
  return { got, send: (data: string) => got.push(JSON.parse(data)), close: () => {}, rows: () => got.filter((message) => message.type === "session.rows") }
}

const user = (id: string): ThreadItem => ({ type: "user", id, text: id })
const text = (id: string): ThreadItem => ({ type: "text", id, text: id, done: true })

test("each client gets the rows that follow what it was sent, and a reply to one client never changes another's", () => {
  const clients = new Clients()
  const [a, b] = [socket(), socket()]
  clients.add(a)
  clients.add(b)
  clients.broadcast({ type: "session.history", tabId: "t", items: [user("u1")] })
  expect([a.rows().length, b.rows().length]).toEqual([1, 1])

  // A resumes another thread in the tab. Only A is sent its history.
  clients.replyTo(a)({ type: "session.history", tabId: "t", items: [user("u9"), text("x9")] })
  expect([a.rows().length, b.rows().length]).toEqual([2, 1])

  // The next event is laid out against what each client holds.
  clients.broadcast({ type: "session.event", tabId: "t", event: { kind: "item", item: text("x1") } })
  const ids = (client: ReturnType<typeof socket>) => (client.rows().at(-1) as Extract<CoreMessage, { type: "session.rows" }>).rows.map((row) => row.id)
  expect(ids(b)).toEqual(["u1", "x1"])
  expect(ids(a)).toEqual(["u9", "x9", "x1"])

  // A message with no rows to follow is sent alone.
  clients.broadcast({ type: "recent", projects: [] })
  expect(a.got.at(-1)).toEqual({ type: "recent", projects: [] })
  expect(a.got.at(-2)?.type).toBe("session.rows")
})

test("a closed tab's thread starts again from nothing", () => {
  const clients = new Clients()
  const a = socket()
  clients.add(a)
  clients.broadcast({ type: "session.history", tabId: "t", items: [user("u1")] })
  clients.forget("t")
  clients.broadcast({ type: "session.event", tabId: "t", event: { kind: "item", item: text("x1") } })
  const last = a.rows().at(-1) as Extract<CoreMessage, { type: "session.rows" }>
  expect(last.rows.map((row) => row.id)).toEqual(["x1"])
})

test("a client that left is sent nothing", () => {
  const clients = new Clients()
  const a = socket()
  clients.add(a)
  clients.remove(a)
  clients.broadcast({ type: "recent", projects: [] })
  clients.replyTo(a)({ type: "recent", projects: [] })
  expect(a.got).toEqual([])
})

test("ends the link of a client whose message was dropped, and sends it nothing that follows from it", () => {
  const clients = new Clients()
  const sent: string[] = []
  const closed: unknown[] = []
  const a = { send: (data: string) => (sent.push(data), 0), close: (...why: unknown[]) => void closed.push(why) }
  clients.add(a)
  clients.broadcast({ type: "session.history", tabId: "t", items: [user("u1")] })
  expect(sent).toHaveLength(1)
  expect(closed).toEqual([[1011, "A message from the core could not be sent."]])
})

test("sends text an agent cut inside an emoji with a replacement character, so the client can read the message", () => {
  const clients = new Clients()
  const a = { sent: [] as string[], send: (data: string) => a.sent.push(data), close: () => {} }
  clients.add(a)
  clients.broadcast({ type: "session.history", tabId: "t", items: [user("😀".slice(0, 1))] })
  expect(a.sent.every((data) => !/\\ud[89a-f][0-9a-f]{2}/i.test(data))).toBe(true)
  expect((JSON.parse(a.sent[0]!) as Extract<CoreMessage, { type: "session.history" }>).items[0]).toMatchObject({ text: "\ufffd" })
})
