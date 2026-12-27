import { expect, test } from "bun:test"
import type { ThreadItem } from "@comet/protocol"
import type { Store } from "../../src/desktop/store"
import { Transcripts } from "../../src/desktop/transcripts"
import { LoopStore } from "../../src/engine/store"
import { createRng } from "./prng"

const texts = (items: readonly ThreadItem[]) => items.flatMap((i) => (i.type === "user" || i.type === "text" ? [i.text] : []))

test("however Comet's turns and an agent's own CLI take turns, a thread holds each message once, in order", async () => {
  let filled = 0, afterCompaction = 0, self = 0
  for (let seed = 1; seed <= 250; seed++) {
    const rng = createRng(seed), ls = new LoopStore(":memory:"), said: string[] = []
    const id = ls.createThread({ project: "/p", agent: "claude", nativeSessionId: "s" })
    let native: ThreadItem[] = [], clock = 1_000_000, made = 0, reads = 0, compacted = false
    const threads = { changedAt: async () => ({ stamp: `${++reads}`, at: Number.MAX_SAFE_INTEGER }), history: async () => structuredClone(native) }
    const transcripts = new Transcripts({ loopStore: ls } as unknown as Store, { get: () => ({ threads }) } as never, {} as never, () => {})
    const look = async () => {
      const before = texts(ls.getItemsById(id)), added = await transcripts.catchUp(ls.getThreadById(id)!, () => true), now = texts(ls.getItemsById(id))
      if (now.join() !== said.join()) throw new Error(`seed ${seed}: ${now.join()} is not ${said.join()}`)
      if (now.join() !== before.join()) expect(added).toBe(true)
      expect(await transcripts.catchUp(ls.getThreadById(id)!, () => true)).toBe(false)
    }
    const say = (type: "user" | "text", more: object = {}): ThreadItem => {
      const n = ++made, item = { type, id: `n${n}`, text: `${type}-${n}`, at: (clock += rng.int(1, 4_000)), ...(type === "text" ? { done: true } : {}), ...more } as ThreadItem
      said.push(`${type}-${n}`); native.push(item)
      return item
    }
    const recorder = ls.recorder("claude", "/p", { threadId: id, settings: { agent: "claude", model: "default", permissionMode: "default" }, onSessionId: () => {} })!
    recorder.bind("s")
    // A live item comes a moment after the agent wrote it, and only a sent message has the agent's id.
    const live = (item: ThreadItem, itemId: string) => recorder.take({ kind: "item", item: { ...item, id: itemId, at: (item as { at: number }).at + rng.int(0, 20) } as ThreadItem })
    const run = (selfStarted: boolean) => {
      const asked = say("user", selfStarted ? { selfStarted } : {})
      if (selfStarted) self++
      live(asked, selfStarted ? `self-started:${asked.id}` : asked.id)
      for (let n = rng.int(0, 3); n > 0; n--) { const reply = say("text"); live(reply, `live-${reply.id}`) }
      if (rng.bool()) recorder.take({ kind: "item", item: { type: "result", id: `r-${asked.id}`, durationMs: 1, isError: false } })
      native.push({ type: "result", id: `result:${asked.id}`, durationMs: 1, isError: false })
      recorder.take({ kind: "status", busy: false })
      clock += 1_000
    }
    run(false)
    for (let step = 0; step < 12; step++) {
      await look()
      const what = rng.pick(["comet", "comet", "outside", "outside", "compact"] as const)
      if (what === "compact") { native = [{ type: "compaction", id: `compaction:${step}`, status: "done" }]; compacted = true; continue }
      if (what === "comet") { run(false); while (rng.bool(0.4)) run(true); continue }
      if (compacted) { afterCompaction++; compacted = false }
      for (let turns = rng.int(1, 3); turns > 0; turns--) {
        const { id: asked } = say("user"), result: ThreadItem = { type: "result", id: `result:${asked}`, durationMs: 1, isError: false }
        for (let n = rng.int(0, 4); n > 0; n--) {
          say("text")
          // The agent's history ends an open turn too.
          if (rng.bool(0.3)) { filled++; native.push(result); await look(); native.pop() }
        }
        native.push(result)
      }
      clock += 1_000
    }
    await look()
    ls.close()
  }
  expect(Math.min(filled, afterCompaction, self)).toBeGreaterThan(100)
})
