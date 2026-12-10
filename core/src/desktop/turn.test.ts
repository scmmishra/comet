import { expect, test } from "bun:test"
import type { ThreadEvent } from "@comet/protocol"
import { forcedStop } from "../engine/turn-items"
import { TurnWatch } from "./turn"

const result = (fields: { isError?: boolean; stopped?: boolean } = {}): ThreadEvent => ({ kind: "item", item: { type: "result", id: "r", durationMs: 1, isError: false, ...fields } })
const error: ThreadEvent = { kind: "item", item: { type: "error", id: "e", message: "lost" } }
const idle: ThreadEvent = { kind: "status", busy: false }

/** How a turn made of `events` ends. */
const ending = (...events: ThreadEvent[]) => {
  const watch = new TurnWatch()
  return events.map((event) => watch.take(event)).at(-1)
}

test("tells how a turn ended from its result, and counts a turn with an error or no result as failed", () => {
  expect(ending(result(), idle)).toEqual({ outcome: "done", held: false })
  expect(ending(result({ stopped: true }), idle)).toEqual({ outcome: "interrupted", held: true })
  expect(ending(result({ isError: true }), idle)).toEqual({ outcome: "error", held: true })
  expect(ending(result(), error, idle)).toEqual({ outcome: "error", held: true })
  expect(ending(idle)).toEqual({ outcome: "error", held: false })
  // A message is not a result, so a turn with only its message still failed.
  expect(ending({ kind: "item", item: { type: "user", id: "u1", text: "Hi" } }, idle)).toEqual({ outcome: "error", held: false })
})

test("a turn ends only when its session is no longer busy, and the next turn starts afresh", () => {
  const watch = new TurnWatch()
  expect(watch.take({ kind: "status", busy: true })).toBeUndefined()
  expect(watch.take(error)).toBeUndefined()
  expect(watch.take(idle)).toEqual({ outcome: "error", held: true })
  watch.take(result())
  expect(watch.take({ kind: "text.delta", id: "t", delta: "Hi" })).toBeUndefined()
  expect(watch.take(idle)).toEqual({ outcome: "done", held: false })
  // A failed turn does not hold the queue for the turn after it.
  watch.take(error)
  watch.take(idle)
  expect(watch.take(idle)).toEqual({ outcome: "error", held: false })
})

test("names the message the running turn answers", () => {
  const watch = new TurnWatch()
  expect(watch.message).toBeUndefined()
  watch.take({ kind: "item", item: { type: "user", id: "u1", text: "Hello" } })
  expect(watch.message).toBe("u1")
})

const user = (id: string, extra: object = {}): ThreadEvent => ({ kind: "item", item: { type: "user", id, text: id, ...extra } })
const named = (id: string): ThreadEvent => ({ kind: "item", item: { type: "result", id, durationMs: 1, isError: false } })
/** What the turn that `events` ends is named after. */
const name = (...events: ThreadEvent[]) => {
  const watch = new TurnWatch()
  for (const event of events) watch.take(event)
  return [watch.message, watch.lastMessage]
}

test("a result that names its turn's message names the turn, and any other leaves it to the last message that joined", () => {
  expect(name(user("u1"), user("u2", { steered: true }), named("result:u1"))).toEqual(["u1", "u2"])
  expect(name(user("u1"), user("u2", { steered: true }), named("sdk-uuid"))).toEqual(["u2", "u2"])
  expect(name(user("self-started:k", { selfStarted: true }), named("result:self-started:k"))).toEqual(["self-started:k", "self-started:k"])
  // A message that waits has not joined the turn.
  expect(name(user("u1"), user("u2", { steered: true, waiting: true }), named("sdk-uuid"))).toEqual(["u1", "u1"])
  expect(name(user("u1"), user("u2", { steered: true }), { kind: "item", item: forcedStop() })).toEqual(["u2", "u2"])
  expect(name(user("u1"), user("u2", { steered: true }), { kind: "item", item: forcedStop("u1") })).toEqual(["u1", "u2"])
})
