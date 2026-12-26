import { expect, test } from "bun:test"
import type { ThreadEvent } from "@comet/protocol"
import type { DriverSession, DriverSessionConfig, Emit, SessionMirror } from "./driver"
import { sanitizeText, SessionRunner } from "./session"

test("sanitizes lone UTF-16 surrogates, allows synchronous onUnsent and items.remove during close, and suppresses late callbacks", () => {
  const events: ThreadEvent[] = []
  const callbacks: string[] = []
  let innerEmit!: Emit
  let innerOptions!: DriverSessionConfig
  let innerClosed = 0

  const runner = new SessionRunner(
    (emit, options) => {
      innerEmit = emit
      innerOptions = options
      return {
        busy: false,
        send() {},
        interrupt: async () => {},
        forceStop: () => false,
        configure: async () => {},
        answerPermission() {},
        answerQuestion() {},
        close() {
          innerClosed += 1
          emit({ kind: "items.remove", ids: ["m1"] })
          options.onUnsent?.([{ id: "m1", text: "unread" }])
          emit({ kind: "status", busy: false })
          options.onSessionId("late-id")
        },
      } satisfies DriverSession
    },
    (event) => events.push(event),
    {
      settings: { agent: "claude", model: "default", permissionMode: "default" },
      onSessionId: (id) => callbacks.push(`id:${id}`),
      onUnsent: (msgs) => callbacks.push(`unsent:${msgs.map((m) => m.id).join(",")}`),
    },
  )

  const dirty = `hi\uD800world`
  expect(sanitizeText(dirty)).toBe("hi\uFFFDworld")
  innerEmit({ kind: "text.delta", id: "t1", delta: dirty })
  innerEmit({ kind: "thought.delta", id: "th1", delta: dirty, label: `plan\uD800` })
  innerEmit({ kind: "subagent.items", id: "sa1", items: [{ type: "text", id: "st1", text: dirty, done: false }] })
  innerEmit({ kind: "item", item: { type: "text", id: "t2", text: dirty, done: true } })
  innerOptions.onSessionId("s1")

  expect(events).toEqual([
    { kind: "text.delta", id: "t1", delta: "hi\uFFFDworld" },
    { kind: "thought.delta", id: "th1", delta: "hi\uFFFDworld", label: "plan\uFFFD" },
    { kind: "subagent.items", id: "sa1", items: [{ type: "text", id: "st1", text: "hi\uFFFDworld", done: false }] },
    { kind: "item", item: { type: "text", id: "t2", text: "hi\uFFFDworld", done: true } },
  ])
  expect(callbacks).toEqual(["id:s1"])

  runner.close()
  runner.close()
  expect(innerClosed).toBe(1)
  expect(callbacks).toEqual(["id:s1", "unsent:m1"])
  expect(events).toHaveLength(5)
  expect(events[4]).toEqual({ kind: "items.remove", ids: ["m1"] })

  innerEmit({ kind: "status", busy: true })
  innerEmit({ kind: "items.remove", ids: ["m2"] })
  innerOptions.onSessionId("s2")
  innerOptions.onUnsent?.([{ id: "m2", text: "late" }])
  expect(events).toHaveLength(5)
  expect(callbacks).toEqual(["id:s1", "unsent:m1"])
})

test("forwards sanitized events and lifecycle hooks to optional SessionMirror and flushes on close", () => {
  const mirrorCalls: string[] = []
  let innerEmit!: Emit
  let innerOptions!: DriverSessionConfig
  const mirror: SessionMirror = {
    take: (event) => mirrorCalls.push(`take:${event.kind}:${event.kind === "text.delta" ? event.delta : ""}`),
    bind: (id) => mirrorCalls.push(`bind:${id}`),
    lost: () => mirrorCalls.push("lost"),
    renamed: (title) => mirrorCalls.push(`renamed:${title}`),
    flush: () => mirrorCalls.push("flush"),
  }
  const moves: string[] = []
  const runner = new SessionRunner(
    (emit, options) => {
      innerEmit = emit
      innerOptions = options
      return {
        busy: false,
        send() {},
        interrupt: async () => {},
        forceStop: () => false,
        configure: async () => {},
        answerPermission() {},
        answerQuestion() {},
        close() {
          emit({ kind: "items.remove", ids: ["m1"] })
          emit({ kind: "status", busy: false })
        },
      }
    },
    () => {},
    { settings: { agent: "antigravity", model: "default", permissionMode: "default" }, threadId: "thr_1", onSessionId: () => {}, onSessionLost: () => {}, onRenamed: () => {}, onMoved: (dir) => moves.push(dir) },
    mirror,
  )
  expect(innerOptions.threadId).toBeUndefined()

  innerEmit({ kind: "text.delta", id: "x", delta: "ok\uD800" })
  innerOptions.onSessionId("s1")
  innerOptions.onRenamed?.("New title")
  innerOptions.onMoved?.("/wt")
  innerOptions.onSessionLost?.()
  runner.close()
  innerEmit({ kind: "status", busy: true })
  innerOptions.onMoved?.("/late")
  expect(moves).toEqual(["/wt"])
  expect(mirrorCalls).toEqual(["take:text.delta:ok\uFFFD", "bind:s1", "renamed:New title", "lost", "flush", "take:items.remove:"])
})

test("stamps clientId on sent and steered user items, preserves it across re-emits and onUnsent, and skips self-started items", () => {
  const events: ThreadEvent[] = []
  const unsent: { id: string; text: string; clientId?: string }[] = []
  let innerEmit!: Emit
  let innerOptions!: DriverSessionConfig
  let seq = 0

  const runner = new SessionRunner(
    (emit, options) => {
      innerEmit = emit
      innerOptions = options
      return {
        busy: false,
        send(text) {
          emit({ kind: "item", item: { type: "user", id: `u-${++seq}`, text } })
        },
        steer(text) {
          const id = `s-${++seq}`
          emit({ kind: "item", item: { type: "user", id, text, steered: true, waiting: true } })
        },
        interrupt: async () => {},
        forceStop: () => false,
        configure: async () => {},
        answerPermission() {},
        answerQuestion() {},
        close() {
          emit({ kind: "items.remove", ids: ["s-2"] })
          options.onUnsent?.([{ id: "s-2", text: "Second" }])
        },
      }
    },
    (event) => events.push(event),
    {
      settings: { agent: "claude", model: "default", permissionMode: "default" },
      onSessionId: () => {},
      onUnsent: (messages) => unsent.push(...messages),
    },
  )

  runner.send("First", undefined, "cid-1")
  runner.steer!("Second", undefined, "cid-2")
  innerEmit({ kind: "items.remove", ids: ["s-2"] })
  innerEmit({ kind: "item", item: { type: "user", id: "s-2", text: "Second", steered: true } })
  innerEmit({ kind: "item", item: { type: "user", id: "self-1", text: "Agent woke up", selfStarted: true } })
  runner.send("Third")
  innerOptions.onUnsent?.([{ id: "other", text: "Unrelated" }])
  runner.close()

  expect(events.filter((e) => e.kind === "item").map((e) => e.item)).toEqual([
    { type: "user", id: "u-1", text: "First", clientId: "cid-1" },
    { type: "user", id: "s-2", text: "Second", steered: true, waiting: true, clientId: "cid-2" },
    { type: "user", id: "s-2", text: "Second", steered: true, clientId: "cid-2" },
    { type: "user", id: "self-1", text: "Agent woke up", selfStarted: true },
    { type: "user", id: "u-3", text: "Third" },
  ])
  expect(unsent).toEqual([
    { id: "other", text: "Unrelated" },
    { id: "s-2", text: "Second", clientId: "cid-2" },
  ])
})
