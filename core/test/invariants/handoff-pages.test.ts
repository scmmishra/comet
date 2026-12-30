import { expect, test } from "bun:test"
import type { AgentId, CoreMessage, TabInfo, ThreadItem } from "@comet/protocol"
import { LiveState } from "../../src/desktop/live-state"
import { threadRef, type Handoff } from "../../src/desktop/state"
import { publicSessionId, rowToTabThread, type Store } from "../../src/desktop/store"
import { threadRows } from "../../src/desktop/thread-rows"
import { itemBytes, OLDER_PAGE_BYTES, Transcripts, type FirstPage } from "../../src/desktop/transcripts"
import { Turns } from "../../src/desktop/turns"
import { LoopStore } from "../../src/engine/store"
import { createRng, type Rng } from "./prng"

type History = Extract<CoreMessage, { type: "session.history" }>
type Older = Extract<CoreMessage, { type: "session.older" }>
const AGENTS: readonly AgentId[] = ["claude", "codex", "antigravity"]
const user = (id: string, more: object = {}): ThreadItem => ({ type: "user", id, text: `Asked ${id}`, ...more })
const said = (id: string, bytes = 10): ThreadItem => ({ type: "text", id, text: "x".repeat(bytes), done: true })

// Codex's own history numbers its items from 1 in each thread, so with `numbered` two threads of a chain hold the same ids.
function makeTurns(rng: Rng, count: number, numbered: boolean, prefix: string): ThreadItem[] {
  let made = 0
  const id = () => (numbered ? `item-${++made}` : `${prefix}-${++made}`), items: ThreadItem[] = []
  for (let n = 0; n < count; n++) {
    const asked = id()
    items.push(user(asked, rng.bool(0.15) ? { task: true } : rng.bool(0.1) ? { selfStarted: true } : {}))
    for (let step = rng.int(0, 3); step > 0; step--) items.push(said(id(), rng.pick([20, 2_000, 60_000, 90_000])))
    if (rng.bool(0.05)) items.push(said(id(), OLDER_PAGE_BYTES + 5_000))
    if (rng.bool(0.1)) items.push({ type: "compaction", id: `compaction:${id()}`, status: "done" })
    items.push({ type: "result", id: `result:${asked}`, durationMs: 1, isError: false })
  }
  return items
}

function world(rng: Rng) {
  const ls = new LoopStore(":memory:"), native = new Map<string, ThreadItem[]>()
  const tab: TabInfo = { id: "t", title: "A thread", project: "/p", terminals: [], agent: rng.pick(AGENTS), model: "picked", permissionMode: "default" }
  let top = "", from: string | undefined, depth = 0
  const save = (count: number, handoff: Handoff | undefined) => {
    const agent = rng.pick(AGENTS), session = `s${depth}`, items = makeTurns(rng, count, rng.bool(0.4), `p${depth}`)
    // An old Comet named a source by its agent and session, and read it from the agent.
    if (!handoff && rng.bool(0.2)) { native.set(threadRef(agent, session), items); return { ref: threadRef(agent, session), items } }
    const id = ls.createThread({ project: "/p", agent, nativeSessionId: session, ...(handoff ? { handoff } : {}) })
    ls.importItemsById(id, items)
    for (const i of items) if (i.type === "user" && rng.bool(0.3)) ls.saveTurnChangesById(id, "/p", i.id, [{ path: "a.ts", status: "modified", additions: 1, deletions: 0 }], 1, `result:${i.id}`)
    return { ref: id, items }
  }
  const rewindOf = (items: readonly ThreadItem[]) => { const asked = items.filter((i) => i.type === "user"); return asked.length > 1 && rng.bool(0.3) ? { at: "x", from: rng.pick(asked.slice(1)).id } : undefined }
  let handoff: Handoff | undefined, rewound = false
  for (const parts = rng.int(1, 4); depth < parts; depth++) {
    const { ref, items } = save(rng.pick([0, 1, 3, 8, 25]), handoff), rewind = rewindOf(items)
    rewound ||= !!rewind
    from = ref; handoff = { from, fromModel: `m${depth}`, ...(depth < parts - 1 || rng.bool() ? { toModel: `n${depth}` } : {}), ...(rewind ? { rewind } : {}) }
  }
  const pending = rng.bool(0.3), numbered = rng.bool(0.4)
  if (pending) {
    top = ls.createThread({ project: "/p", handoff })
    // A thread whose session its agent lost keeps items that no client sees until it has a session again.
    if (rng.bool(0.3)) ls.importItemsById(top, makeTurns(rng, 3, numbered, "lost"))
  } else {
    top = ls.createThread({ project: "/p", agent: tab.agent, nativeSessionId: "own", handoff })
    const items = makeTurns(rng, rng.pick([0, 1, 4, 30]), numbered, "own"), rewind = rewindOf(items)
    ls.importItemsById(top, items)
    if (rewind) ls.updateThreadById(top, { rewind })
    if (rng.bool(0.2)) {
      // The copy has the handoff of the thread it is a fork of, and its own items up to a message.
      const last = ls.getItemsById(top).findLast((i) => i.type === "user")?.id
      top = ls.createFork(top, { agent: tab.agent!, project: "/p", title: "Copy", replayReason: "fork", handoff, ...(last ? { upToMessageId: last } : {}) })
    }
  }
  const row = () => ls.getThreadById(top), live = new LiveState()
  const store = {
    loopStore: ls, tab: () => tab, findTab: () => tab, projectOf: () => "/p", threadRow: row, thread: () => rowToTabThread(row()), watch: () => () => true, forkSource: () => ({}), updateThread: () => {}, agentOf: () => tab.agent,
  } as unknown as Store
  const turns = Object.assign(Object.create(Turns.prototype), { store }) as Turns
  const agents = { get: (agent: AgentId) => ({ threads: { history: async (_: string, session: string) => native.get(threadRef(agent, session)) ?? [], context: async () => undefined } }) }
  const errors: CoreMessage[] = [], transcripts = new Transcripts(store, agents as never, turns, (m) => errors.push(m))
  const load = async (page?: FirstPage) => { let got: CoreMessage | undefined; await transcripts.show("t", (m) => (got = m), (items) => live.mergeItems(items), true, page); return got as History }
  return { ls, tab, live, transcripts, errors, pending, rewound, load, top: () => top, publicId: () => publicSessionId(row()!) }
}

test("a handed-over thread in pages gives the same items, order and rows as the whole thread", async () => {
  const seen = { pages: 0, crossed: 0, qualified: 0, pending: 0, live: 0, rewound: 0, taken: 0 }
  for (let seed = 1; seed <= 400; seed++) {
    const rng = createRng(seed), w = world(rng), turns = rng.pick([1, 2, 10])
    try {
      if (rng.bool(0.4)) {
        seen.live++
        // An agent that has not named its session yet has nothing in the store.
        const stored = !w.pending || rng.bool(), items = [user("live-u"), ...Array.from({ length: rng.int(0, 5) }, (_, n) => said(`live-${n}`, 40_000))]
        if (w.pending && stored) w.ls.bindNativeSession(w.top(), w.tab.agent!, "own", "/p")
        w.live.take({ kind: "status", busy: true })
        for (const item of items) { w.live.take({ kind: "item", item }); if (stored) w.ls.upsertItemById(w.top(), item) }
      }
      const whole = await w.load(), rows = (items: readonly ThreadItem[]) => threadRows(items, false)
      expect(whole.older).toBeUndefined()
      const first = await w.load({ turns, live: () => w.live.itemIds(), rows })
      expect(first.rows).toEqual(rows(whole.items))
      let items = [...first.items], older = first.older, holdsAfter = first.items.length
      while (older) {
        // A client drops what it holds of the thread unless the cursor names its first item, so only an id another part holds has more to it.
        if (older !== items[0]!.id) { seen.qualified++; expect(whole.items.filter((i) => i.id === items[0]!.id).length + (w.rewound ? 1 : 0)).toBeGreaterThan(1) }
        expect(older).toMatch(/^[^"\\]{1,128}$/)
        const page = w.transcripts.older("t", older) as Older
        expect(items.length).toBeLessThan(whole.items.length)
        expect(page.items.length).toBeGreaterThan(0)
        const saved = page.items.filter((i) => i.type !== "changes")
        expect(saved.length === 1 || saved.reduce((sum, i) => sum + itemBytes(i), 0) <= OLDER_PAGE_BYTES).toBe(true)
        // The thread goes on between two pages, and may take an id an earlier part has.
        const taken = rng.pick(whole.items).id
        if (!w.pending && rng.bool(0.3) && w.ls.itemPosition(w.top(), taken) === undefined) { seen.taken++; w.ls.upsertItemById(w.top(), said(taken)) }
        seen.pages++; if (page.items.some((i) => i.type === "handoff")) seen.crossed++
        items = [...page.items, ...items]; older = page.older; holdsAfter += page.items.length
      }
      expect(items.map((i) => i.id)).toEqual(whole.items.map((i) => i.id))
      expect(items).toEqual([...whole.items])
      expect(holdsAfter).toBe(whole.items.length)
      expect(w.errors).toEqual([])
      if (w.pending) seen.pending++
      if (w.rewound) seen.rewound++
    } catch (error) { throw new Error(`seed ${seed}`, { cause: error }) } finally { w.ls.close() }
  }
  expect(Math.min(...Object.values(seen))).toBeGreaterThan(30)
})
