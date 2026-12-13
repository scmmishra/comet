import { expect, test } from "bun:test"
import type { CoreMessage, ThreadItem } from "@comet/protocol"
import { Clients } from "./clients"

const socket = () => {
  const got: (CoreMessage | Uint8Array)[] = []
  return { got, send: (data: string | Uint8Array) => got.push(typeof data === "string" ? (JSON.parse(data) as CoreMessage) : data), close: () => {} }
}

const user = (id: string): ThreadItem => ({ type: "user", id, text: id })

test("broadcasts JSON and binary frames, replies to one client, and skips removed clients", () => {
  const clients = new Clients()
  const [a, b] = [socket(), socket()]
  clients.add(a)
  clients.add(b)
  clients.broadcast({ type: "recent", projects: [] })
  clients.broadcastBinary(new Uint8Array([1, 2, 3]))
  clients.replyTo(a)({ type: "notice", message: "only-a" })
  expect(a.got).toEqual([{ type: "recent", projects: [] }, new Uint8Array([1, 2, 3]), { type: "notice", message: "only-a" }])
  expect(b.got).toEqual([{ type: "recent", projects: [] }, new Uint8Array([1, 2, 3])])

  clients.remove(a)
  clients.broadcast({ type: "recent", projects: ["/a"] })
  clients.replyTo(a)({ type: "recent", projects: ["/b"] })
  expect(a.got).toHaveLength(3)
})

test("ends the link of a client whose message was dropped, and sends it nothing that follows from it", () => {
  const clients = new Clients()
  const sent: (string | Uint8Array)[] = []
  const closed: unknown[] = []
  const a = { send: (data: string | Uint8Array) => (sent.push(data), 0), close: (...why: unknown[]) => void closed.push(why) }
  clients.add(a)
  clients.broadcast({ type: "session.history", tabId: "t", items: [user("u1")] })
  clients.broadcast({ type: "recent", projects: [] })
  expect(sent).toHaveLength(1)
  expect(closed).toEqual([[1011, "A message from the core could not be sent."]])
})

test("sends text an agent cut inside an emoji with a replacement character, so the client can read the message", () => {
  const clients = new Clients()
  const a = { sent: [] as string[], send: (data: string | Uint8Array) => a.sent.push(String(data)), close: () => {} }
  clients.add(a)
  clients.broadcast({ type: "session.history", tabId: "t", items: [user("😀".slice(0, 1))] })
  expect(a.sent.every((data) => !/\\ud[89a-f][0-9a-f]{2}/i.test(data))).toBe(true)
  expect((JSON.parse(a.sent[0]!) as Extract<CoreMessage, { type: "session.history" }>).items[0]).toMatchObject({ text: "\ufffd" })
})

test("sends targeted JSON and binary frames only to listed connected sockets", () => {
  const clients = new Clients()
  const [a, b, c] = [socket(), socket(), socket()]
  clients.add(a)
  clients.add(b)
  // c is intentionally not registered in clients.
  clients.sendTo([a, c], { type: "notice", message: "targeted" })
  clients.sendBinaryTo([b, c], new Uint8Array([9, 8]))
  expect(a.got).toEqual([{ type: "notice", message: "targeted" }])
  expect(b.got).toEqual([new Uint8Array([9, 8])])
  expect(c.got).toEqual([])
})
