import { expect, test } from "bun:test"
import { decodeDeflatedFrame, type CoreMessage, type ThreadItem } from "@comet/protocol"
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

const long = "The quick brown fox jumps over the lazy dog. 😀 ".repeat(100)
const history = (text = long): CoreMessage => ({ type: "session.history", tabId: "t", items: [{ type: "user", id: "u", text } satisfies ThreadItem] })

function inflate(frame: string | Uint8Array): string {
  if (typeof frame === "string") throw new Error("Not deflated")
  const { size, data } = decodeDeflatedFrame(frame), json = Bun.inflateSync(new Uint8Array(data))
  expect(json.byteLength).toBe(size)
  return Buffer.from(json).toString()
}

const rawSocket = () => {
  const sent: (string | Uint8Array)[] = []
  return { sent, send: (data: string | Uint8Array) => sent.push(data), close: () => {} }
}

// What a phone and the Mac get for one message.
function sentFor(message: CoreMessage) {
  const clients = new Clients(), [phone, mac] = [rawSocket(), rawSocket()]
  clients.add(phone, { deflated: true })
  clients.add(mac)
  clients.broadcast(message)
  return { phone: phone.sent[0]!, mac: mac.sent[0] as string }
}

test("a deflated message inflates to the very JSON the other clients get, and is smaller", () => {
  const { phone, mac } = sentFor(history())
  expect(inflate(phone)).toBe(mac)
  expect(phone.length).toBeLessThan(mac.length / 3)
})

test("a small message stays as it is", () => {
  const { phone, mac } = sentFor(history("hi"))
  expect(phone).toBe(mac)
})

test("clients that read deflated frames share one, the others get text, and the order holds", () => {
  const clients = new Clients({ onMessage: (_, message, send) => { if (message.type === "session.history") send({ type: "session.rows", tabId: "t", rows: Array.from({ length: 100 }, (_, i) => ({ type: "item", id: `item-${i}` })) }) } })
  const [phone, tablet, mac] = [rawSocket(), rawSocket(), rawSocket()]
  clients.add(phone, { deflated: true })
  clients.add(mac)
  clients.add(tablet, { deflated: true })
  clients.broadcast({ type: "recent", projects: [] })
  clients.broadcast(history())
  clients.broadcastBinary(new Uint8Array([1, 1, 0x61, 0x62]))
  clients.replyTo(phone)(history())

  const types = (sent: (string | Uint8Array)[]) => sent.map((data) => (typeof data === "string" ? JSON.parse(data).type : data[0] === 5 ? JSON.parse(inflate(data)).type : "pty"))
  expect(types(phone.sent)).toEqual(["recent", "session.history", "session.rows", "pty", "session.history", "session.rows"])
  expect(types(mac.sent)).toEqual(["recent", "session.history", "session.rows", "pty"])
  expect(typeof phone.sent[1]).toBe("object"); expect(typeof phone.sent[2]).toBe("object")
  expect(phone.sent[1]).toBe(tablet.sent[1]!)
  expect(mac.sent.filter((data) => typeof data !== "string")).toEqual([new Uint8Array([1, 1, 0x61, 0x62])])
})
