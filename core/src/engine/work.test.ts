import { expect, test } from "bun:test"
import type { Subagent, ThreadEvent } from "@comet/protocol"
import { WorkWatch } from "./work"

function watch() {
  const ends: string[] = []
  const work: WorkWatch = new WorkWatch({
    turnEnded: () => void ends.push(`turn, settled ${work.settled}`),
    holdEnded: () => void ends.push(`hold, settled ${work.settled}`),
  })
  return { work, ends }
}

const status = (busy: boolean): ThreadEvent => ({ kind: "status", busy })
const meta = (id: string, status: Subagent["status"]): ThreadEvent => ({ kind: "subagent.meta", subagent: { id, description: "Helper", status, background: true, startedAt: 1, toolUses: 0 } })
const full = (id: string, status: Subagent["status"]): ThreadEvent => ({ kind: "subagent", subagent: { id, description: "Helper", status, background: true, startedAt: 1, toolUses: 0, items: [] } })

test("a turn with no subagents settles when it ends", () => {
  const { work, ends } = watch()
  expect(work.settled).toBe(true)
  work.take(status(true))
  expect(work.settled).toBe(false)
  work.take(status(false))
  expect(ends).toEqual(["turn, settled true"])
})

test("a subagent that outlives its turn holds the work until the last one ends", () => {
  const { work, ends } = watch()
  for (const event of [status(true), meta("s1", "running"), full("s2", "running"), status(false), meta("s1", "completed")]) work.take(event)
  expect(ends).toEqual(["turn, settled false"])
  work.take(full("s2", "failed"))
  expect(ends).toEqual(["turn, settled false", "hold, settled true"])
})

test("subagents that end inside the turn leave the work to the turn", () => {
  const { work, ends } = watch()
  for (const event of [status(true), meta("s1", "running"), meta("s1", "stopped"), status(false)]) work.take(event)
  expect(ends).toEqual(["hold, settled false", "turn, settled true"])
})

test("a subagent that runs again holds the work again", () => {
  const { work, ends } = watch()
  for (const event of [meta("s1", "running"), meta("s1", "completed"), meta("s1", "running")]) work.take(event)
  expect(ends).toEqual(["hold, settled true"])
  expect(work.settled).toBe(false)
})

test("other events change nothing", () => {
  const { work, ends } = watch()
  work.take({ kind: "item", item: { type: "text", id: "t1", text: "Hi", done: true } })
  expect(ends).toEqual([])
  expect(work.settled).toBe(true)
})

const commands = (...ids: string[]): ThreadEvent => ({ kind: "background", tasks: ids.map((id) => ({ id, label: `run ${id}`, startedAt: 1 })) })

test("a background command holds the work only once it is awaited, and until it leaves the list", () => {
  const { work, ends } = watch()
  for (const event of [status(true), commands("b1", "b2", "b3")]) work.take(event)
  expect(work.setAwaited(["b1", "b2", "nope"], true)).toEqual(["b1", "b2"])
  expect(work.background).toEqual([{ id: "b1", label: "run b1", awaited: true }, { id: "b2", label: "run b2", awaited: true }, { id: "b3", label: "run b3" }])
  for (const event of [status(false), commands("b2", "b3")]) work.take(event)
  expect(ends).toEqual(["turn, settled false"])
  work.take(commands("b3"))
  expect(ends).toEqual(["turn, settled false", "hold, settled true"])
  for (const event of [commands("b1"), commands()]) work.take(event)
  expect(ends).toHaveLength(2)
})

test("an unmarked command never holds the work", () => {
  const { work, ends } = watch()
  for (const event of [status(true), commands("b1"), status(false), commands()]) work.take(event)
  expect(ends).toEqual(["turn, settled true"])
})

test("clearing the last mark releases the work, and a subagent that runs still holds it", () => {
  const { work, ends } = watch()
  for (const event of [commands("b1", "b2"), meta("s1", "running")]) work.take(event)
  work.setAwaited(["b1", "b2"], true)
  work.setAwaited(["b1"], false)
  expect(ends).toEqual([])
  work.setAwaited(["b2"], false)
  expect(ends).toEqual(["hold, settled false"])
  work.take(meta("s1", "completed"))
  expect(ends).toEqual(["hold, settled false", "hold, settled true"])
})

test("work outside the session holds the work, and leaves the session itself settled", () => {
  let held = true
  const work = new WorkWatch({ turnEnded: () => {}, holdEnded: () => {} }, () => held)
  work.take(status(true))
  expect([work.sessionSettled, work.settled]).toEqual([false, false])
  work.take(status(false))
  expect([work.sessionSettled, work.settled]).toEqual([true, false])
  held = false
  expect(work.settled).toBe(true)
})
