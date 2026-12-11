import { expect, jest, test } from "bun:test"
import type { RunSettings, ThreadEvent, ThreadItem } from "@comet/protocol"
import { AppServer } from "../../src/drivers/codex/server"
import { CodexSession } from "../../src/drivers/codex/session"
import { ModelCatalog } from "../../src/drivers/codex/models"
import { fakeAppServer, MODELS } from "../../src/drivers/codex/test-app-server"
import { createRng, type Rng } from "./prng"

const DIR = "/Users/ada/project"
const THREAD = "thread-1"
const SETTINGS: RunSettings = { agent: "codex", model: "default", permissionMode: "default" }
const REQUEST_TIMEOUT_MS = 2 * 60_000
const SEEDS = 300
const STEPS = 60

type Status = "completed" | "failed" | "interrupted"

interface CodexTurn {
  readonly id: string
  readonly owner: string
  readonly compacts: boolean
  readonly events: (() => void)[]
  ended?: Status
  // Its turn/start reply came after the request timed out.
  lateStart: boolean
  // Its turn/start timed out before Comet ended the message, so Comet must give the message up.
  abandoned: boolean
}

interface Reply {
  readonly turn: CodexTurn
  readonly give: () => void
  readonly slow: boolean
}

const codexTurn = (id: string, status: string, extra: object = {}) => ({ id, items: [], itemsView: "notLoaded", status, error: null, startedAt: 1790296989, completedAt: null, durationMs: null, ...extra })

const flush = async (ready: () => boolean = () => false) => {
  for (let i = 0; i < 400 && !ready(); i++) await Promise.resolve()
}

function simulate(rng: Rng) {
  const codex = fakeAppServer()
  const trace: string[] = []
  const turns = new Map<string, CodexTurn>()
  const replies: Reply[] = []
  let nextTurn = 0
  let compactOwner: string | undefined

  codex.answer("model/list", { data: MODELS, nextCursor: null })
  codex.answer("config/read", { config: {}, layers: null })
  codex.answer("thread/start", { thread: { id: THREAD }, model: "gpt-6.1-sol" })
  codex.answer("thread/unsubscribe", { status: "unsubscribed" })

  const notify = (method: string, params: object) => codex.notify(method, { threadId: THREAD, ...params })
  const finish = (turn: CodexTurn, status: Status, items: object[] = []) => () => {
    turn.ended = status
    notify("turn/completed", { turn: codexTurn(turn.id, status, { items, ...(status === "failed" ? { error: { message: `${turn.id} failed` } } : {}) }) })
  }

  codex.answer("turn/start", (params: { clientUserMessageId: string }) => {
    const turn: CodexTurn = { id: `turn-${++nextTurn}`, owner: params.clientUserMessageId, compacts: false, events: [], lateStart: false, abandoned: false }
    turns.set(turn.id, turn)
    const reply = `${turn.id} answer`
    turn.events.push(
      () => notify("turn/started", { turn: codexTurn(turn.id, "inProgress") }),
      () => notify("item/completed", { turnId: turn.id, item: { type: "agentMessage", id: `${turn.id}-m`, phase: "final_answer", text: reply } }),
      finish(turn, rng.bool(0.2) ? "failed" : "completed"),
    )
    const { promise, resolve } = Promise.withResolvers<unknown>()
    const startedAt = rng.bool() ? null : 1790296989
    replies.push({ turn, slow: rng.bool(0.35), give: () => resolve({ turn: codexTurn(turn.id, "inProgress", { startedAt }) }) })
    return promise
  })

  codex.answer("thread/compact/start", () => {
    const turn: CodexTurn = { id: `compact-${++nextTurn}`, owner: compactOwner!, compacts: true, events: [], lateStart: false, abandoned: false }
    turns.set(turn.id, turn)
    const item = { type: "contextCompaction", id: `${turn.id}-c` }
    turn.events.push(() => notify("turn/started", { turn: codexTurn(turn.id, "inProgress") }))
    if (rng.bool(0.25)) turn.events.push(finish(turn, "failed"))
    else turn.events.push(() => notify("item/started", { turnId: turn.id, item }), () => notify("item/completed", { turnId: turn.id, item }), finish(turn, "completed", [item]))
    return {}
  })

  const interrupted: string[] = []
  const interruptedRunning: string[] = []
  codex.answer("turn/interrupt", (params: { turnId: string }) => {
    interrupted.push(params.turnId)
    const turn = turns.get(params.turnId)
    if (turn?.ended === undefined) interruptedRunning.push(params.turnId)
    if (turn && turn.ended === undefined) turn.events.splice(0, turn.events.length, finish(turn, "interrupted"))
    return {}
  })

  const server = new AppServer(codex.launch)
  // Another tab keeps the shared app-server alive, so a timeout fails only this tab's request.
  server.own("other-tab", { notify: () => {}, request: () => undefined, lost: () => {} })
  const events: ThreadEvent[] = []
  const session = new CodexSession(DIR, (event) => void events.push(event), { settings: SETTINGS, onSessionId: () => {} }, server, new ModelCatalog(server))
  const items = () => events.flatMap((event): ThreadItem[] => (event.kind === "item" ? [event.item] : []))

  return { codex, session, events, items, trace, turns, replies, interrupted, interruptedRunning, setCompactOwner: (id: string) => void (compactOwner = id) }
}

async function run(seed: number) {
  const rng = createRng(seed)
  const sim = simulate(rng)
  const { session, events, items, trace, turns, replies } = sim
  const sent: { id: string; compacts: boolean }[] = []
  const results = new Map<string, number>()
  const fail = (why: string) => { throw new Error(`seed ${seed}: ${why}\n${trace.join("\n")}`) }

  const lastBusy = () => events.findLast((e): e is Extract<ThreadEvent, { kind: "status" }> => e.kind === "status")?.busy ?? false
  const deliverable = () => [
    ...replies.filter((r) => !r.slow || r.turn.lateStart).map((r) => ({ label: `reply turn/start ${r.turn.id}${r.turn.lateStart ? " (late)" : ""}`, act: () => { replies.splice(replies.indexOf(r), 1); r.give() } })),
    ...[...turns.values()].filter((t) => t.events.length).map((t) => ({ label: `${t.id} ${t.events.length} events left`, act: () => t.events.shift()!() })),
  ]
  const canTimeOut = () => replies.some((r) => !r.turn.lateStart)

  const send = (compacts: boolean) => {
    const before = items().length
    session.send(compacts ? "/compact" : `message ${sent.length + 1}`)
    const user = items().slice(before).find((i) => i.type === "user")
    if (!user) fail("send emitted no user item")
    if (compacts) sim.setCompactOwner(user!.id)
    sent.push({ id: user!.id, compacts })
    trace.push(`send ${compacts ? "/compact" : "message"} ${user!.id}`)
  }

  const timeOut = () => {
    trace.push("two minutes pass")
    for (const { turn } of replies) {
      turn.lateStart = true
      turn.abandoned = !results.has(`result:${turn.owner}`)
    }
    jest.advanceTimersByTime(REQUEST_TIMEOUT_MS)
  }

  const check = (step: number) => {
    if (session.busy !== lastBusy()) fail(`step ${step}: busy is ${session.busy} but the last status said ${lastBusy()}`)
    for (const item of items()) {
      if (item.type !== "result" || results.has(item.id)) continue
      const owner = item.id.slice("result:".length)
      const turn = [...turns.values()].find((t) => t.owner === owner && t.ended !== undefined)
      if (!turn) fail(`step ${step}: ${item.id} came before its Codex turn ended`)
      if (turn!.abandoned) fail(`step ${step}: ${item.id} ended a turn whose turn/start timed out first`)
      if (item.isError !== (turn!.ended === "failed")) fail(`step ${step}: ${item.id} isError=${item.isError} but ${turn!.id} ended ${turn!.ended}`)
      results.set(item.id, step)
    }
    const counts = new Map<string, number>()
    for (const item of items()) if (item.type === "result") counts.set(item.id, (counts.get(item.id) ?? 0) + 1)
    for (const [id, n] of counts) if (n > 1) fail(`step ${step}: ${id} was emitted ${n} times`)
  }

  jest.useFakeTimers()
  try {
    for (let step = 0; step < STEPS; step++) {
      const options = deliverable()
      const idle = !session.busy
      const roll = rng.next()
      if (idle && (roll < 0.3 || (!options.length && !canTimeOut()))) send(sent.length > 0 && rng.bool(0.35))
      else if (canTimeOut() && (roll < 0.4 || !options.length)) timeOut()
      else if (options.length) { const o = rng.pick(options); trace.push(o.label); o.act() }
      await flush()
      check(step)
    }
    trace.push("-- drain --")
    for (let step = STEPS; ; step++) {
      const options = deliverable()
      if (options.length) { const o = rng.pick(options); trace.push(o.label); o.act() }
      else if (canTimeOut()) timeOut()
      else break
      await flush()
      check(step)
    }
  } finally {
    jest.useRealTimers()
  }

  if (session.busy) fail("the session is still busy after Codex sent every event")
  const errors = items().filter((i): i is Extract<ThreadItem, { type: "error" }> => i.type === "error" && i.message.includes("did not answer turn/start"))
  for (const m of sent) {
    const result = results.has(`result:${m.id}`)
    const abandoned = [...turns.values()].some((t) => t.owner === m.id && t.abandoned)
    if (result === abandoned) fail(`${m.id} has result=${result} and abandoned=${abandoned}; it needs exactly one`)
  }
  const abandoned = [...turns.values()].filter((t) => t.abandoned)
  if (errors.length !== abandoned.length) fail(`expected ${abandoned.length} timeout errors, got ${errors.length}`)
  for (const t of turns.values()) {
    if (t.abandoned && !sim.interrupted.includes(t.id)) fail(`Comet gave up ${t.id} but never interrupted it`)
    // Comet may interrupt a turn that already ended. It must never stop one it still runs for a message.
    if (!t.lateStart && sim.interruptedRunning.includes(t.id)) fail(`Comet interrupted ${t.id} while it still ran for its message`)
  }
  for (const m of sent.filter((m) => m.compacts)) {
    const turn = [...turns.values()].find((t) => t.owner === m.id)!
    const compaction = items().findLast((i): i is Extract<ThreadItem, { type: "compaction" }> => i.type === "compaction" && i.id === `${turn.id}-c`)
    if (turn.ended === "completed" && compaction?.status !== "done") fail(`${turn.id} compacted but its item is ${compaction?.status}`)
  }
  return { sent: sent.length, timeouts: errors.length }
}

test("Codex turns end once, on their own Codex turn, under random timeouts, late replies and compaction", async () => {
  let sent = 0, timeouts = 0
  for (let seed = 1; seed <= SEEDS; seed++) {
    const r = await run(seed)
    sent += r.sent; timeouts += r.timeouts
  }
  // Guards against a generator that stops reaching the paths this test exists for.
  expect(sent).toBeGreaterThan(SEEDS * 3)
  expect(timeouts).toBeGreaterThan(SEEDS / 2)
}, 60_000)
