import { afterEach, describe, expect, test } from "bun:test"
import type { AgentId, QueuedMessage, ThreadEvent, ThreadItem } from "@comet/protocol"
import type { Driver, DriverReading, DriverSession } from "../../src/engine/driver"
import type { LoopStore } from "../../src/engine/store"
import { until } from "../../src/test-support"

export interface PermissionProbe {
  readonly requestId: string
  readonly settled: Promise<unknown>
}

export interface QuestionProbe {
  readonly requestId: string
  readonly settled: Promise<unknown>
}

export interface DriverContractHarness {
  readonly session: DriverSession
  readonly events: ThreadEvent[]
  readonly store: LoopStore
  readonly sessionIds: string[]
  readonly unsent: QueuedMessage[][]
  reducedItems(): ThreadItem[]
  sessionLostCount(): number
  completeTurnWithTextAndThought(thoughtText: string, chunks: readonly string[]): Promise<void>
  emitLoneSurrogateDelta(rawChunk: string): Promise<void>
  emitToolStartAndComplete(command: string, output: string): Promise<void>
  emitPermissionRequest(): Promise<PermissionProbe>
  emitQuestionRequest(): Promise<QuestionProbe>
  finishRunningTurn(stopped?: boolean): Promise<void>
  acknowledgeInterrupt(): Promise<void>
  acceptOrDropSteer(mode: "take" | "drop-on-interrupt", steerText: string): Promise<void>
  simulateCrash(): Promise<void>
  emitLateNoiseAfterClose(): void
  cleanup(): Promise<void> | void
}

export interface DriverProbe {
  readonly driver: Driver
  known(): DriverReading
  signOut(): void
  cleanup?(): void
}

export interface DriverContractFactory {
  openDriver(): DriverProbe
  open(options?: { readonly resume?: string; readonly permissionMode?: "default" | "bypassPermissions" }): DriverContractHarness
}

const transient = (item: ThreadItem) => item.type === "permission" || item.type === "question"

export function reduceThreadEvents(events: readonly ThreadEvent[]): { readonly items: ThreadItem[]; readonly busy: boolean } {
  let items: ThreadItem[] = []
  let busy = false
  for (const event of events) {
    if (event.kind === "item") {
      const idx = items.findIndex((i) => i.id === event.item.id)
      if (idx >= 0) items[idx] = event.item
      else items.push(event.item)
    } else if (event.kind === "text.delta") {
      const idx = items.findIndex((i) => i.id === event.id)
      const cur = idx >= 0 ? items[idx] : undefined
      if (cur?.type === "text") items[idx] = { ...cur, text: cur.text + event.delta }
    } else if (event.kind === "thought.delta") {
      const idx = items.findIndex((i) => i.id === event.id)
      const cur = idx >= 0 ? items[idx] : undefined
      if (cur?.type === "thinking") {
        items[idx] = { ...cur, text: (cur.text ?? "") + event.delta, ...(event.label !== undefined ? { label: event.label } : {}) }
      }
    } else if (event.kind === "items.remove") {
      const victims = new Set(event.ids)
      items = items.filter((i) => !victims.has(i.id))
    } else if (event.kind === "status") {
      busy = event.busy
    }
  }
  return { items, busy }
}

export function defineDriverContract(driverId: AgentId, factory: DriverContractFactory) {
  describe(`Driver contract: ${driverId}`, () => {
    const active: DriverContractHarness[] = []
    const open = (opts?: { readonly resume?: string; readonly permissionMode?: "default" | "bypassPermissions" }) => {
      const h = factory.open(opts)
      active.push(h)
      return h
    }

    afterEach(async () => {
      for (const h of active.splice(0)) await h.cleanup()
    })

    test("1. runs full turn lifecycle (user -> status -> sessionId -> thought/text -> result -> LoopStore parity)", async () => {
      const h = open()
      h.session.send("Explain contract")
      expect(h.session.busy).toBe(true)

      await h.completeTurnWithTextAndThought("**Thinking**", ["Hello ", "contract"])
      await until(() => !h.session.busy && h.events.some((e) => e.kind === "item" && e.item.type === "result"))

      expect(h.sessionIds.length).toBeGreaterThanOrEqual(1)
      const sid = h.sessionIds[0]!
      const live = h.reducedItems()
      expect(live.some((i) => i.type === "user" && i.text === "Explain contract")).toBe(true)
      expect(live.some((i) => i.type === "thinking")).toBe(true)
      expect(live.some((i) => i.type === "text" && i.text === "Hello contract" && i.done)).toBe(true)
      expect(live.some((i) => i.type === "result" && !i.isError)).toBe(true)

      const mirrored = h.store.history(driverId, sid)
      expect(mirrored.filter((i) => !transient(i))).toEqual(live.filter((i) => !transient(i)))
    })

    test("2. sanitizes lone UTF-16 surrogates at SessionRunner ingress", async () => {
      const h = open()
      h.session.send("Bad UTF-16")
      await h.emitLoneSurrogateDelta("prefix-\uD800-suffix")
      await until(() => !h.session.busy && h.reducedItems().some((i) => i.type === "result"))

      const texts = h.reducedItems().filter((i): i is Extract<ThreadItem, { type: "text" }> => i.type === "text")
      expect(texts.length).toBeGreaterThanOrEqual(1)
      for (const t of texts) {
        expect(t.text.isWellFormed()).toBe(true)
        expect(t.text).toContain("prefix-\uFFFD-suffix")
      }
      for (const event of h.events) {
        if (event.kind === "text.delta") expect(event.delta.isWellFormed()).toBe(true)
      }
    })

    test("3. emits open then completed tool call and mirrors result into LoopStore", async () => {
      const h = open()
      h.session.send("Run pwd")
      await h.emitToolStartAndComplete("pwd", "/work/app")
      await h.finishRunningTurn(false)
      await until(() => !h.session.busy)

      const sid = h.sessionIds[0]!
      const live = h.reducedItems()
      const tools = live.filter((i): i is Extract<ThreadItem, { type: "tool" }> => i.type === "tool")
      expect(tools.some((t) => t.name === "Bash" && t.result && !t.result.isError)).toBe(true)
      expect(h.store.history(driverId, sid).filter((i) => !transient(i))).toEqual(live.filter((i) => !transient(i)))
    })

    test("4. handles permission request allow, decline, and dismissal on close", async () => {
      const h = open({ permissionMode: "default" })
      h.session.send("Ask perm")
      const p1 = await h.emitPermissionRequest()
      await until(() => h.reducedItems().some((i) => i.type === "permission" && i.requestId === p1.requestId && !i.answered))
      h.session.answerPermission(p1.requestId, "allow")
      await p1.settled
      await until(() => h.reducedItems().find((i) => i.type === "permission" && i.requestId === p1.requestId)?.type === "permission")
      const resolved1 = h.reducedItems().find((i) => i.type === "permission" && i.requestId === p1.requestId)
      expect(resolved1?.type === "permission" && resolved1.answered).toBe(true)

      const p2 = await h.emitPermissionRequest()
      await until(() => h.reducedItems().some((i) => i.type === "permission" && i.requestId === p2.requestId && !i.answered))
      h.session.answerPermission(p2.requestId, "decline")
      await p2.settled

      const p3 = await h.emitPermissionRequest()
      await until(() => h.reducedItems().some((i) => i.type === "permission" && i.requestId === p3.requestId && !i.answered))
      h.session.close()
      await p3.settled
    })

    test("5. handles question request answer and dismissal", async () => {
      const h = open({ permissionMode: "default" })
      h.session.send("Ask question")
      const q1 = await h.emitQuestionRequest()
      await until(() => h.reducedItems().some((i) => i.type === "question" && i.requestId === q1.requestId))
      const qItem = h.reducedItems().find((i): i is Extract<ThreadItem, { type: "question" }> => i.type === "question" && i.requestId === q1.requestId)!
      const key = qItem.questions[0]!.question
      h.session.answerQuestion(q1.requestId, { [key]: "A" })
      await q1.settled

      const q2 = await h.emitQuestionRequest()
      await until(() => h.reducedItems().some((i) => i.type === "question" && i.requestId === q2.requestId))
      h.session.close()
      await q2.settled
    })

    test("6. supports graceful interrupt() with stopping event and immediate forceStop()", async () => {
      const h1 = open()
      h1.session.send("Turn one")
      await until(() => h1.sessionIds.length > 0)
      const intPromise = h1.session.interrupt()
      await until(() => h1.events.some((e) => e.kind === "stopping"))
      await h1.acknowledgeInterrupt()
      await intPromise
      await until(() => !h1.session.busy)
      const r1 = h1.reducedItems().find((i): i is Extract<ThreadItem, { type: "result" }> => i.type === "result")
      expect(r1?.stopped).toBe(true)

      const h2 = open()
      h2.session.send("Turn two")
      await until(() => h2.sessionIds.length > 0)
      void h2.session.interrupt()
      await until(() => h2.events.some((e) => e.kind === "stopping"))
      expect(h2.session.forceStop()).toBe(true)
      expect(h2.session.busy).toBe(false)
      expect(h2.events.some((e) => e.kind === "status" && !e.busy)).toBe(true)
    })

    test("7. delivers mid-turn steer() and returns unread steer via onUnsent on close/stop", async () => {
      const h1 = open()
      h1.session.send("Initial")
      await until(() => h1.sessionIds.length > 0)
      h1.session.steer?.("delivered steer")
      await h1.acceptOrDropSteer("take", "delivered steer")
      await until(() => !h1.session.busy)
      const taken = h1.reducedItems().find((i): i is Extract<ThreadItem, { type: "user" }> => i.type === "user" && i.text === "delivered steer")
      expect(taken).toBeDefined()
      expect(taken?.waiting).toBeUndefined()

      const h2 = open()
      h2.session.send("Initial")
      await until(() => h2.sessionIds.length > 0)
      h2.session.steer?.("unread steer")
      await h2.acceptOrDropSteer("drop-on-interrupt", "unread steer")
      h2.session.close()
      expect(h2.unsent.flat().map((m) => m.text)).toContain("unread steer")
    })

    test("8. detects missing/stale session on resume and calls onSessionLost", async () => {
      const h = open({ resume: "missing-session-id" })
      h.session.send("Resume missing")
      await until(() => h.sessionLostCount() > 0 && !h.session.busy)
      expect(h.sessionLostCount()).toBe(1)
    })

    test("9. recovers cleanly when harness exits/crashes mid-turn", async () => {
      const h = open()
      h.session.send("Will crash")
      await h.simulateCrash()
      await until(() => !h.session.busy)
      expect(h.session.busy).toBe(false)
      expect(h.reducedItems().some((i) => i.type === "error")).toBe(true)
    })

    test("10. enforces idempotent close() and suppresses late post-close emissions", async () => {
      const h = open()
      h.session.send("Before close")
      await until(() => h.sessionIds.length > 0)
      const countAtClose = h.events.length
      h.session.close()
      h.session.close()
      const afterSecondClose = h.events.length
      h.emitLateNoiseAfterClose()
      await Bun.sleep(10)
      expect(h.events.length).toBe(afterSecondClose)
      expect(afterSecondClose).toBeGreaterThanOrEqual(countAtClose)
    })

    test("11. names the model that runs with the context numbers, by the name the session announced", async () => {
      const h = open()
      h.session.send("How full is it?")
      await h.completeTurnWithTextAndThought("Thinking", ["Full"])
      const read = () => h.events.flatMap((e) => (e.kind === "context" && e.reading ? [e.reading] : []))
      await until(() => read().length > 0)
      const announced = h.events.flatMap((e) => (e.kind === "init" ? [e.model] : [])).at(-1)
      expect(announced).toBeTruthy()
      expect(read().at(-1)!.model).toBe(announced)
    })

    test("12. drops the plan usage as soon as it finds the account signed out", async () => {
      const { driver, known, signOut, cleanup } = factory.openDriver()
      try {
        await driver.inspect()
        await driver.refreshUsage()
        expect(known().usage?.windows).toHaveLength(1)
        signOut()
        await driver.inspect()
        expect(known()).toMatchObject({ state: "signed-out" })
        expect(known().usage).toBeUndefined()
      } finally {
        driver.close()
        cleanup?.()
      }
    })
  })
}
