import { expect, test } from "bun:test"
import type { ThreadEvent } from "@comet/protocol"
import { RequestBroker, type OpenRequest } from "./requests"

test("tracks open requests, enforces item type on answers, settles idempotently, and settles all", async () => {
  const events: ThreadEvent[] = []
  const broker = new RequestBroker<string, OpenRequest<string>>((event) => events.push(event))

  const permPromise = broker.hold((resolve) => ({
    item: { type: "permission", id: "permission:p1", requestId: "p1", tool: "Bash", kind: "command", detail: "rm -rf", allowSession: true },
    resolve,
  }))
  const qPromise = broker.hold((resolve) => ({
    item: { type: "question", id: "question:q1", requestId: "q1", questions: [] },
    resolve,
  }))

  expect(broker.waiting).toBe(true)
  expect(broker.has("p1")).toBe(true)

  // Type mismatch must be ignored cleanly.
  expect(broker.answerPermission("q1", "allow", (_req, ans) => ans)).toBe(false)
  expect(broker.answerQuestion("p1", { a: "1" }, () => "ok")).toBe(false)

  const seenAfter: string[] = []
  expect(broker.answerPermission("p1", "allow", (_req, ans) => ans, (_req, rep) => seenAfter.push(rep))).toBe(true)
  expect(await permPromise).toBe("allow")
  expect(seenAfter).toEqual(["allow"])
  expect(broker.has("p1")).toBe(false)
  // Duplicate answer is a no-op.
  expect(broker.answerPermission("p1", "decline", (_req, ans) => ans)).toBe(false)

  broker.settleAll(() => "dismissed")
  expect(await qPromise).toBe("dismissed")
  expect(broker.waiting).toBe(false)
  expect(events.filter((e) => e.kind === "item" && e.item.type !== "user")).toHaveLength(4)
})
