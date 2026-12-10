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
