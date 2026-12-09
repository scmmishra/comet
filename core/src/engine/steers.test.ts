import { expect, test } from "bun:test"
import type { QueuedMessage, ThreadEvent, ThreadItem } from "@comet/protocol"
import { SteerBuffer } from "./steers"

type UserItem = Extract<ThreadItem, { type: "user" }>

const user = (id: string, text: string, waiting = false): UserItem => ({
  type: "user",
  id,
  text,
  ...(waiting ? { waiting: true } : {}),
})

test("buffers steers in order, tracks acceptance, lowers waiting steers, and clears waiting when taken", () => {
  const events: ThreadEvent[] = []
  const buffer = new SteerBuffer((event) => events.push(event))

  buffer.add(user("s1", "First"))
  buffer.add(user("s2", "Second", true))
  expect(buffer.size).toBe(2)
  expect(buffer.ids()).toEqual(["s1", "s2"])

  buffer.markAccepted("s1")
  expect(buffer.isAccepted("s1")).toBe(true)
  expect(buffer.isAccepted("s2")).toBe(false)

  buffer.setWaiting("s1")
  expect(events.at(-1)).toEqual({ kind: "item", item: user("s1", "First", true) })

  events.length = 0
  buffer.lower()
  expect(events).toEqual([
    { kind: "items.remove", ids: ["s1", "s2"] },
    { kind: "item", item: user("s1", "First", true) },
    { kind: "item", item: user("s2", "Second", true) },
  ])

  events.length = 0
  buffer.take("s1")
  expect(events).toEqual([{ kind: "item", item: user("s1", "First") }])
  expect(buffer.isAccepted("s1")).toBe(false)
  expect(buffer.takeAll().map((i) => i.id)).toEqual(["s2"])
  expect(events.at(-1)).toEqual({ kind: "item", item: user("s2", "Second") })
  expect(buffer.empty).toBe(true)
})

test("returns filtered or all unread steers to the queue and removes them from the thread", () => {
  const events: ThreadEvent[] = []
  const returned: QueuedMessage[][] = []
  const buffer = new SteerBuffer((event) => events.push(event), (msgs) => returned.push([...msgs]))

  buffer.add(user("s1", "One", true))
  buffer.add(user("s2", "Two", true))
  buffer.markAccepted("s1")

  buffer.returnToQueue((item) => !buffer.isAccepted(item.id))
  expect(events.at(-1)).toEqual({ kind: "items.remove", ids: ["s2"] })
  expect(returned).toEqual([[{ id: "s2", text: "Two" }]])
  expect(buffer.ids()).toEqual(["s1"])

  buffer.returnToQueue()
  expect(returned.at(-1)).toEqual([{ id: "s1", text: "One" }])
  expect(buffer.empty).toBe(true)
})
