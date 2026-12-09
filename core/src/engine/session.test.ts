import { expect, test } from "bun:test"
import type { ThreadEvent } from "@comet/protocol"
import type { DriverSession, DriverSessionConfig, Emit } from "./driver"
import { sanitizeText, SessionRunner } from "./session"

test("sanitizes lone UTF-16 surrogates, allows synchronous onUnsent during close, and suppresses late callbacks", () => {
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
          options.onUnsent?.([{ id: "m1", text: "unread" }])
          // Events and metadata callbacks during close must still be dropped.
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
  innerEmit({ kind: "item", item: { type: "text", id: "t2", text: dirty, done: true } })
  innerOptions.onSessionId("s1")

  expect(events).toEqual([
    { kind: "text.delta", id: "t1", delta: "hi\uFFFDworld" },
    { kind: "item", item: { type: "text", id: "t2", text: "hi\uFFFDworld", done: true } },
  ])
  expect(callbacks).toEqual(["id:s1"])

  runner.close()
  runner.close()
  expect(innerClosed).toBe(1)
  expect(callbacks).toEqual(["id:s1", "unsent:m1"])

  // Post-close late emission or async onUnsent must be suppressed.
  innerEmit({ kind: "status", busy: true })
  innerOptions.onSessionId("s2")
  innerOptions.onUnsent?.([{ id: "m2", text: "late" }])
  expect(events).toHaveLength(2)
  expect(callbacks).toEqual(["id:s1", "unsent:m1"])
})
