import { expect, test } from "bun:test"
import type { Subagent, ThreadEvent } from "@comet/protocol"
import { WorkWatch } from "./work"

function watch() {
  const ends: string[] = []
  const work: WorkWatch = new WorkWatch({
    turnEnded: () => void ends.push(`turn, settled ${work.settled}`),
    subagentsEnded: () => void ends.push(`subagents, settled ${work.settled}`),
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
  expect(ends).toEqual(["turn, settled false", "subagents, settled true"])
})

test("subagents that end inside the turn leave the work to the turn", () => {
  const { work, ends } = watch()
  for (const event of [status(true), meta("s1", "running"), meta("s1", "stopped"), status(false)]) work.take(event)
  expect(ends).toEqual(["subagents, settled false", "turn, settled true"])
})

test("a subagent that runs again holds the work again", () => {
  const { work, ends } = watch()
  for (const event of [meta("s1", "running"), meta("s1", "completed"), meta("s1", "running")]) work.take(event)
  expect(ends).toEqual(["subagents, settled true"])
  expect(work.settled).toBe(false)
})

test("other events change nothing", () => {
  const { work, ends } = watch()
  work.take({ kind: "item", item: { type: "text", id: "t1", text: "Hi", done: true } })
  work.take({ kind: "background", tasks: [{ id: "b1", label: "npm run dev", startedAt: 1 }] })
  expect(ends).toEqual([])
  expect(work.settled).toBe(true)
})
