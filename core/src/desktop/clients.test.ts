import { expect, test } from "bun:test"
import type { CoreMessage, ThreadItem, ThreadRow } from "@comet/protocol"
import { DesktopClients } from "./clients"

/** A client that keeps what it was sent and maintains laid-out rows from history + patches. */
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

test("each desktop client gets rows embedded in session.history and incremental patches, isolated per socket", () => {
  const clients = new DesktopClients()
  const [a, b] = [socket(), socket()]
  clients.add(a)
  clients.add(b)
  clients.broadcast({ type: "session.history", tabId: "t", items: [user("u1")] })
  expect(a.got).toHaveLength(1)
  expect(a.got[0]).toMatchObject({ type: "session.history", rows: [{ type: "item", id: "u1" }] })
  expect(b.got[0]).toMatchObject({ type: "session.history", rows: [{ type: "item", id: "u1" }] })

  // A resumes another thread in the tab. Only A is sent its history.
  clients.replyTo(a)({ type: "session.history", tabId: "t", items: [user("u9"), text("x9")] })
  expect(a.currentRows().map((r) => r.id)).toEqual(["u9", "x9"])
  expect(b.currentRows().map((r) => r.id)).toEqual(["u1"])

  // The next event emits a tail patch tailored to each client's state.
  clients.broadcast({ type: "session.event", tabId: "t", event: { kind: "item", item: text("x1") } })
  expect(b.got.at(-1)).toEqual({ type: "session.rows.patch", tabId: "t", from: 1, rows: [{ type: "item", id: "x1" }] })
  expect(a.got.at(-1)).toEqual({ type: "session.rows.patch", tabId: "t", from: 2, rows: [{ type: "item", id: "x1" }] })
  expect(b.currentRows().map((row) => row.id)).toEqual(["u1", "x1"])
  expect(a.currentRows().map((row) => row.id)).toEqual(["u9", "x9", "x1"])

  // A message with no rows to follow is sent alone.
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
