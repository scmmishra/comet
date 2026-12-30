import { expect, test } from "bun:test"
import type { ThreadEvent } from "@comet/protocol"
import { DeltaCoalescer } from "./coalescer"

test("emits first delta immediately, coalesces burst within window, and flushes on non-delta events", async () => {
  const sent: Array<{ readonly tabId: string; readonly event: ThreadEvent }> = []
  const coalescer = new DeltaCoalescer((tabId, event) => sent.push({ tabId, event }), 25)

  coalescer.push("t1", { kind: "text.delta", id: "m1", delta: "Hel" })
  expect(sent).toEqual([{ tabId: "t1", event: { kind: "text.delta", id: "m1", delta: "Hel" } }])

  coalescer.push("t1", { kind: "text.delta", id: "m1", delta: "lo" })
  coalescer.push("t1", { kind: "text.delta", id: "m1", delta: "!" })
  expect(sent).toHaveLength(1)

  await Bun.sleep(40)
  expect(sent).toEqual([
    { tabId: "t1", event: { kind: "text.delta", id: "m1", delta: "Hel" } },
    { tabId: "t1", event: { kind: "text.delta", id: "m1", delta: "lo!" } },
  ])

  await Bun.sleep(35)
  coalescer.push("t1", { kind: "thought.delta", id: "th1", delta: "First", label: "First" })
  coalescer.push("t1", { kind: "thought.delta", id: "th1", delta: " step", label: "First step" })
  coalescer.push("t1", { kind: "thought.delta", id: "th1", delta: "." })
  coalescer.push("t1", { kind: "status", busy: false })
  expect(sent.slice(2)).toEqual([
    { tabId: "t1", event: { kind: "thought.delta", id: "th1", delta: "First", label: "First" } },
    { tabId: "t1", event: { kind: "thought.delta", id: "th1", delta: " step.", label: "First step" } },
    { tabId: "t1", event: { kind: "status", busy: false } },
  ])
  coalescer.close()
})

const copy = (id: string, item: string, text: string): ThreadEvent => ({ kind: "subagent.items", id, items: [{ type: "text", id: item, text, done: false }], toolUses: 0 })
const thought = (id: string, item: string, text: string): ThreadEvent => ({ kind: "subagent.items", id, items: [{ type: "thinking", id: item, text, kind: "thought", label: "Look" }], toolUses: 0 })
function copies(pauseMs?: number) {
  const sent: ThreadEvent[] = []
  return { sent, coalescer: new DeltaCoalescer((_, event) => sent.push(event), 12, undefined, 250, pauseMs) }
}

test.each([["reply", copy], ["thinking", thought]] as const)("sends a long %s of a subagent again only as it grows, also while others write", (_, written) => {
  const { sent, coalescer } = copies(), PIECE = "x".repeat(40), size = 26_000
  for (let text = PIECE; text.length <= size; text += PIECE) for (const id of ["s1", "s2"]) {
    coalescer.push("t1", written(id, `${id}-m`, text))
    coalescer.push("t1", { kind: "text.delta", id: "m0", delta: "y" })
  }
  for (const id of ["s1", "s2"]) {
    const bytes = sent.reduce((sum, event) => sum + (event.kind === "subagent.items" && event.id === id ? JSON.stringify(event).length : 0), 0)
    expect(bytes).toBeGreaterThan(size)
    expect(bytes).toBeLessThan(size * 15)
  }
  coalescer.close()
})

test("sends the rest of a subagent's text once it pauses, and no copy after its tab closed", async () => {
  const { sent, coalescer } = copies(20), first = "x".repeat(100)
  for (const tab of ["t1", "t2"]) for (const more of ["", "a", "ab"]) coalescer.push(tab, thought("s1", "m1", first + more))
  coalescer.drop("t2")
  await Bun.sleep(60)
  expect(sent).toEqual([thought("s1", "m1", first), thought("s1", "m1", first), thought("s1", "m1", `${first}ab`)])
  coalescer.push("t1", thought("s1", "m1", `${first}abc`))
  coalescer.close()
  await Bun.sleep(60)
  expect(sent).toHaveLength(3)
})

test("sends the text a subagent wrote before anything else about it, and never brings it back", async () => {
  const { sent, coalescer } = copies(20), first = "x".repeat(100)
  const others: ThreadEvent[] = [
    { kind: "subagent.items.remove", id: "s1", ids: ["m1"] },
    { kind: "subagent.meta", subagent: { id: "s1", description: "Look", status: "stopped", background: false, startedAt: 0, toolUses: 0 } },
    copy("s1", "m2", "Next"),
  ]
  for (const other of others) {
    sent.length = 0
    for (const event of [copy("s1", "m1", first), copy("s1", "m1", `${first}ab`), other]) coalescer.push("t1", event)
    await Bun.sleep(40)
    expect(sent).toEqual([copy("s1", "m1", first), copy("s1", "m1", `${first}ab`), other])
  }
  coalescer.close()
})
