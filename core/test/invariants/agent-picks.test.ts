import { afterEach, expect, test } from "bun:test"
import type { ClientMessage, CoreMessage, TabInfo, ThreadItem } from "@comet/protocol"
import { writeFileSync } from "node:fs"
import { join } from "node:path"
import { Delegations } from "../../src/delegate/delegations"
import { openDesktop } from "../../src/desktop"
import { ToolSessions } from "../../src/engine/mcp/sessions"
import { Agents } from "../../src/engine/registry"
import { LoopStore, loopDbPath } from "../../src/engine/store"
import { Terminals } from "../../src/engine/terminal/terminals"
import { dispatch, type Send } from "../../src/platform/handlers"
import { fakeAgent, tempFolder } from "../../src/test-support"
import { createRng } from "./prng"

type History = Extract<CoreMessage, { type: "session.history" }>
const AGENTS = ["claude", "codex", "antigravity"] as const
const TURNS = 2
const task = () => new Promise((resolve) => setImmediate(resolve))
const turns = (count: number): ThreadItem[] => Array.from({ length: count }, (_, n): ThreadItem[] => [
  { type: "user", id: `u${n}`, text: `Turn ${n}` }, { type: "text", id: `a${n}`, text: `Reply ${n}`, done: true }, { type: "result", id: `result:u${n}`, durationMs: 1, isError: false },
]).flat()

const home = process.env.COMET_HOME
afterEach(() => { if (home === undefined) delete process.env.COMET_HOME; else process.env.COMET_HOME = home })

async function run(seed: number) {
  const rng = createRng(seed), project = tempFolder("picks")
  process.env.COMET_HOME = tempFolder("home")
  let tab: TabInfo = { id: "a", title: "A thread", project, terminals: [], agent: "claude", model: "default", permissionMode: "default" }
  writeFileSync(join(process.env.COMET_HOME, "window.json"), JSON.stringify({ tabs: [tab], active: "a", threads: { a: { sessionId: "s1", agent: "claude" } }, recent: [] }))
  const claude = fakeAgent("claude"), store = new LoopStore(loopDbPath())
  // Comet keeps no copy of an empty history, so each read of one waits for the agent.
  const history = turns(rng.bool(0.6) ? 0 : rng.int(1, 8))
  claude.history = history
  const agents = new Agents(() => {}, { coreVersion: "0.0.0", compactIdle: () => false }, { claude: claude.make, codex: fakeAgent("codex").make, antigravity: fakeAgent("antigravity").make }, { store })
  const window = openDesktop({
    broadcast: () => {}, terminals: new Terminals({ output: () => {}, exit: () => {} }), agents, loopStore: store, delegations: new Delegations(agents), tools: new ToolSessions(() => "http://127.0.0.1:0/mcp"),
    tabClosed: () => {}, worktreeGoing: () => {}, tabsChanged: () => {}, turnEnded: () => {}, threadShown: () => {}, stale: () => {},
  })
  const connect = async (asks: boolean) => {
    const got: History[] = [], reply: Send = (m) => { if (m.type === "session.history") got.push(m) }
    const greeted = window.tabs.greet(reply, asks), ask = (message: ClientMessage) => void dispatch(window.handlers, message, reply)
    if (asks) ask({ type: "thread.load", tabId: "a", turns: TURNS })
    await task()
    return { got, reply, ask, greeted }
  }
  let release: (() => void) | undefined
  const answer = () => { release?.(); release = undefined; claude.holdHistory = undefined }
  const mac = await connect(false)
  let phone = await connect(true), overlaps = 0
  for (let step = rng.int(4, 16); step > 0; step--) {
    const what = rng.pick(["agent", "agent", "agent", "model", "slow", "slow", "answer", "drop"] as const)
    if (what === "agent" || what === "model") {
      tab = { ...tab, model: `m${step}`, ...(what === "agent" ? { agent: rng.pick(AGENTS) } : {}) }
      if (release) overlaps++
      rng.pick([mac, phone]).ask({ type: "tabs.save", tabs: [tab], active: "a" })
    } else if (what === "slow" && !release) { const held = Promise.withResolvers<void>(); release = held.resolve; claude.holdHistory = held.promise }
    else if (what === "answer") answer()
    else if (what === "drop") { window.tabs.forgetClient(phone.reply); phone = await connect(true) }
    await task()
  }
  answer()
  for (let quiet = 0; quiet < 5; quiet++) { await task(); for (const { reply } of [mac, phone]) await window.tabs.whenSettled(reply) }
  const fresh = await connect(false)
  await fresh.greeted
  const thread = fresh.got.at(-1)!.items, page = phone.got.at(-1)
  const outcome = { mac: mac.got.at(-1)?.items, phone: page?.items, more: !!page?.older }
  window.stop(); store.close()
  const from = page ? Math.max(0, thread.length - page.items.length) : 0
  expect({ seed, ...outcome }).toEqual({ seed, mac: thread, phone: thread.slice(from), more: from > 0 })
  // An empty page is a tail of any thread, so the page must also hold the turns the phone asked for.
  expect(page!.items.filter((i) => i.type === "user" || i.type === "handoff").length).toBeGreaterThanOrEqual(Math.min(TURNS, thread.filter((i) => i.type === "user" || i.type === "handoff").length))
  return { overlaps, handedOver: thread.some((i) => i.type === "handoff"), paged: from > 0 }
}

test("however picks of an agent overlap with slow reads and a phone that connects again, each client ends with the thread as it is", async () => {
  let overlaps = 0, handedOver = 0, paged = 0
  for (let seed = 1; seed <= 200; seed++) {
    const seen = await run(seed)
    overlaps += seen.overlaps; handedOver += +seen.handedOver; paged += +seen.paged
  }
  expect(Math.min(overlaps, handedOver, paged)).toBeGreaterThan(20)
}, 30_000)
