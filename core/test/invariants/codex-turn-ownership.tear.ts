import { assert, choice, host, test, type Choice } from "@anomaly/tear/mbt"
import type { RunSettings, ThreadEvent, ThreadItem } from "@comet/protocol"
import { AppServer } from "../../src/drivers/codex/server"
import { CodexSession } from "../../src/drivers/codex/session"
import { ModelCatalog } from "../../src/drivers/codex/models"
import { fakeAppServer, MODELS } from "../../src/drivers/codex/test-app-server"

const DIR = "/Users/ada/project"
const THREAD = "thread-1"
const SETTINGS: RunSettings = { agent: "codex", model: "default", permissionMode: "default" }
const REQUEST_TIMEOUT_MS = 2 * 60_000

type Status = "completed" | "failed" | "interrupted"
// "finish" and "compact" are where the action's `fail` decides the outcome.
type Phase = "started" | "message" | "finish" | "compact" | "itemCompleted" | "finishOk" | "interrupted"

interface CodexTurn {
  readonly id: string
  readonly owner: string
  readonly compacts: boolean
  phases: Phase[]
  ended?: Status
  // A timeout fired while its turn/start reply was still held back.
  lateStart: boolean
  // The message's outcome when nothing raced the timeout. A reply or event given in the timeout's
  // own step may reach Comet either side of the timer, so then either outcome is right.
  expect?: Outcome
}

type Outcome = "result" | "timeout"

type Act =
  | { op: "send"; compact: boolean }
  | { op: "reply"; turn: string; startedAt: boolean }
  | { op: "event"; turn: string; fail: boolean }
  | { op: "timeout" }

interface Snap { busy: boolean; outcomes: Record<string, Outcome | null>; pendingReplies: string[]; openTurns: string[] }

const codexTurn = (id: string, status: string, extra: object = {}) => ({ id, items: [], itemsView: "notLoaded", status, error: null, startedAt: 1790296989, completedAt: null, durationMs: null, ...extra })

class CodexHarness {
  readonly codex = fakeAppServer()
  readonly events: ThreadEvent[] = []
  readonly turns = new Map<string, CodexTurn>()
  readonly replies = new Map<string, (startedAt: boolean) => void>()
  readonly sent: { id: string; compacts: boolean }[] = []
  readonly interrupted: string[] = []
  readonly interruptedRunning: string[] = []
  readonly touchedThisStep = new Set<string>()
  readonly timedOutThisStep = new Set<string>()
  readonly session: CodexSession
  private nextTurn = 0
  private compactOwner?: string

  constructor() {
    const { codex } = this
    codex.answer("model/list", { data: MODELS, nextCursor: null })
    codex.answer("config/read", { config: {}, layers: null })
    codex.answer("thread/start", { thread: { id: THREAD }, model: "gpt-6.1-sol" })
    codex.answer("thread/unsubscribe", { status: "unsubscribed" })
    codex.answer("turn/start", (params: { clientUserMessageId: string }) => {
      const turn = this.addTurn(`turn-${++this.nextTurn}`, params.clientUserMessageId, false, ["started", "message", "finish"])
      const { promise, resolve } = Promise.withResolvers<unknown>()
      this.replies.set(turn.id, (startedAt) => resolve({ turn: codexTurn(turn.id, "inProgress", { startedAt: startedAt ? 1790296989 : null }) }))
      return promise
    })
    codex.answer("thread/compact/start", () => {
      this.addTurn(`compact-${++this.nextTurn}`, this.compactOwner!, true, ["started", "compact"])
      return {}
    })
    codex.answer("turn/interrupt", (params: { turnId: string }) => {
      this.interrupted.push(params.turnId)
      const turn = this.turns.get(params.turnId)
      if (turn && turn.ended === undefined) {
        this.interruptedRunning.push(params.turnId)
        turn.phases = ["interrupted"]
      }
      return {}
    })

    const server = new AppServer(codex.launch)
    // Another tab keeps the shared app-server alive, so a timeout fails only this tab's request.
    server.own("other-tab", { notify: () => {}, request: () => undefined, lost: () => {} })
    this.session = new CodexSession(DIR, (event) => void this.events.push(event), { settings: SETTINGS, onSessionId: () => {} }, server, new ModelCatalog(server))
  }

  private addTurn(id: string, owner: string, compacts: boolean, phases: Phase[]) {
    const turn: CodexTurn = { id, owner, compacts, phases, lateStart: false }
    this.turns.set(id, turn)
    return turn
  }

  items = () => this.events.flatMap((event): ThreadItem[] => (event.kind === "item" ? [event.item] : []))
  results = () => this.items().filter((i): i is Extract<ThreadItem, { type: "result" }> => i.type === "result")
  lastBusy = () => this.events.findLast((e): e is Extract<ThreadEvent, { kind: "status" }> => e.kind === "status")?.busy ?? false
  openTurns = () => [...this.turns.values()].filter((t) => t.phases.length)
  canTimeOut = () => [...this.replies.keys()].some((id) => !this.turns.get(id)!.lateStart)
  atRest = () => !this.session.busy && !this.replies.size && !this.openTurns().length

  // Each message's results and timeout errors. Comet sends only when idle, so every item after a
  // user item and before the next one belongs to that user item's message.
  outcomes() {
    const out = new Map<string, Outcome[]>(this.sent.map((m) => [m.id, []]))
    let current: string | undefined
    for (const item of this.items()) {
      if (item.type === "user") current = item.id
      else if (item.type === "result") out.get(item.id.slice("result:".length))?.push("result")
      else if (item.type === "error" && item.message.includes("did not answer turn/start") && current) out.get(current)?.push("timeout")
    }
    return out
  }

  send(compact: boolean) {
    // Desktop queues a message while the session is busy, and sends only when it is idle.
    if (this.session.busy) return
    const before = this.items().length
    this.session.send(compact ? "/compact" : `message ${this.sent.length + 1}`)
    const user = this.items().slice(before).find((i) => i.type === "user")
    assert(user !== undefined, "send-emits-user-item")
    if (compact) this.compactOwner = user!.id
    this.sent.push({ id: user!.id, compacts: compact })
  }

  reply(id: string, startedAt: boolean) {
    const give = this.replies.get(id)
    if (!give) return
    this.replies.delete(id)
    this.touchedThisStep.add(id)
    give(startedAt)
  }

  event(id: string, fail: boolean) {
    const turn = this.turns.get(id)
    const phase = turn?.phases.shift()
    if (!turn || !phase) return
    this.touchedThisStep.add(id)
    const notify = (method: string, params: object) => this.codex.notify(method, { threadId: THREAD, ...params })
    const finish = (status: Status, items: object[] = []) => {
      turn.ended = status
      notify("turn/completed", { turn: codexTurn(turn.id, status, { items, ...(status === "failed" ? { error: { message: `${turn.id} failed` } } : {}) }) })
    }
    const item = { type: "contextCompaction", id: `${turn.id}-c` }
    switch (phase) {
      case "started": return notify("turn/started", { turn: codexTurn(turn.id, "inProgress") })
      case "message": return notify("item/completed", { turnId: turn.id, item: { type: "agentMessage", id: `${turn.id}-m`, phase: "final_answer", text: `${turn.id} answer` } })
      case "finish": return finish(fail ? "failed" : "completed")
      case "compact":
        if (fail) return finish("failed")
        turn.phases = ["itemCompleted", "finishOk"]
        return notify("item/started", { turnId: turn.id, item })
      case "itemCompleted": return notify("item/completed", { turnId: turn.id, item })
      case "finishOk": return finish("completed", [item])
      case "interrupted": return finish("interrupted")
    }
  }

  // Two minutes pass: every turn/start still unanswered times out.
  markTimeout() {
    const outcomes = this.outcomes()
    for (const id of this.replies.keys()) {
      const turn = this.turns.get(id)!
      if (turn.lateStart) continue
      turn.lateStart = true
      turn.expect = outcomes.get(turn.owner)?.length ? "result" : "timeout"
      this.timedOutThisStep.add(id)
    }
  }

  // Runs once every action of the step has run, so a round's order cannot hide a race.
  endStep() {
    for (const id of this.timedOutThisStep) if (this.touchedThisStep.has(id) && this.turns.get(id)!.expect === "timeout") this.turns.get(id)!.expect = undefined
    this.timedOutThisStep.clear()
    this.touchedThisStep.clear()
  }
}

const codexHost = host<CodexHarness, Act, null, Snap>({
  clock: "virtual",
  open: () => new CodexHarness(),
  async act(app, a, ctx) {
    switch (a.op) {
      case "send": app.send(a.compact); break
      case "reply": app.reply(a.turn, a.startedAt); break
      case "event": app.event(a.turn, a.fail); break
      case "timeout": app.markTimeout(); await ctx.clock!.advanceMs(REQUEST_TIMEOUT_MS); break
    }
    return null
  },
  settle: (app) => app.endStep(),
  observe: (app) => ({
    busy: app.session.busy,
    outcomes: Object.fromEntries([...app.outcomes()].map(([id, o]) => [id, o.join(",") as Outcome || null])),
    pendingReplies: [...app.replies.keys()],
    openTurns: app.openTurns().map((t) => `${t.id}:${t.phases[0]}`),
  }),
})

export default test<Act, undefined, { codex: typeof codexHost }>({
  id: "codex-turn-ownership",
  description: "Codex turns end once, on their own Codex turn, under timeouts, late replies and compaction",
  maxSteps: 40,
  concurrency: 2,
  hosts: { codex: codexHost },
  choices(w): Choice<Act>[] {
    const app = w.apps.codex
    const out: Choice<Act>[] = []
    if (!app.session.busy) {
      out.push(choice<Act>({ op: "send", compact: false }, 3))
      if (app.sent.length) out.push(choice<Act>({ op: "send", compact: true }, 2))
    }
    for (const id of app.replies.keys()) {
      out.push(choice<Act>({ op: "reply", turn: id, startedAt: true }, 2))
      out.push(choice<Act>({ op: "reply", turn: id, startedAt: false }, 2))
    }
    for (const turn of app.openTurns()) {
      const decides = turn.phases[0] === "finish" || turn.phases[0] === "compact"
      out.push(choice<Act>({ op: "event", turn: turn.id, fail: false }, 4))
      if (decides) out.push(choice<Act>({ op: "event", turn: turn.id, fail: true }, 1))
    }
    if (app.canTimeOut()) out.push(choice<Act>({ op: "timeout" }, 2))
    return out
  },
  act(w, a) {
    w.hosts.codex.send(a)
  },
  check(w) {
    const app = w.apps.codex
    assert(app.session.busy === app.lastBusy(), "busy-matches-status", `busy is ${app.session.busy} but the last status said ${app.lastBusy()}`)

    for (const r of app.results()) {
      const owner = r.id.slice("result:".length)
      const turn = [...app.turns.values()].find((t) => t.owner === owner && t.ended !== undefined)
      assert(turn !== undefined, "result-after-turn-end", `${r.id} came before its Codex turn ended`)
      assert(r.isError === (turn!.ended === "failed"), "result-error-matches", `${r.id} isError=${r.isError} but ${turn!.id} ended ${turn!.ended}`)
    }
    const outcomes = app.outcomes()
    for (const [id, o] of outcomes) assert(o.length <= 1, "one-outcome-per-message", `${id} ended ${o.length} times: ${o.join(", ")}`)
    const outcome = (t: CodexTurn) => outcomes.get(t.owner)?.[0]
    const turns = [...app.turns.values()]
    for (const t of turns) {
      if (t.expect && outcome(t)) assert(outcome(t) === t.expect, "outcome-as-expected", `${t.owner} ended with ${outcome(t)}, but ${t.id} should end it with ${t.expect}`)
    }
    // Comet may interrupt a turn that already ended. It must never stop one it still runs for a message.
    for (const id of app.interruptedRunning) {
      const t = app.turns.get(id)!
      assert(outcome(t) === "timeout", "no-interrupt-of-running", `Comet interrupted ${id} while it still ran for its message`)
    }

    if (!app.atRest()) return
    for (const [id, o] of outcomes) assert(o.length === 1, "message-ends", `${id} never ended`)
    for (const t of turns) {
      if (outcome(t) === "timeout") assert(app.interrupted.includes(t.id), "timed-out-turn-interrupted", `Comet gave up ${t.id} but never interrupted it`)
    }
    for (const t of turns.filter((t) => t.compacts && t.ended === "completed")) {
      const compaction = app.items().findLast((i): i is Extract<ThreadItem, { type: "compaction" }> => i.type === "compaction" && i.id === `${t.id}-c`)
      assert(compaction?.status === "done", "compaction-done", `${t.id} compacted but its item is ${compaction?.status}`)
    }
  },
})
