import { expect, test } from "bun:test"
import { InFlight, untilAborted } from "./abort"

test("InFlight coalesces concurrent waiters and aborts the underlying work only when all waiters abort", async () => {
  const inflight = new InFlight<string>()
  let calls = 0
  let workAborted = false
  let finish!: (value: string) => void

  const work = (signal: AbortSignal) => {
    calls++
    signal.addEventListener("abort", () => {
      workAborted = true
    })
    return new Promise<string>((resolve) => {
      finish = resolve
    })
  }

  const first = new AbortController()
  const second = new AbortController()
  const p1 = inflight.run("k", work, { signal: first.signal, label: "job" })
  const p2 = inflight.run("k", work, { signal: second.signal, label: "job" })
  expect(calls).toBe(1)

  first.abort()
  await expect(p1).rejects.toMatchObject({ name: "AbortError" })
  expect(workAborted).toBe(false)

  finish("done")
  expect(await p2).toBe("done")
  expect(workAborted).toBe(false)

  // When the sole waiter aborts, the underlying signal is aborted immediately.
  const sole = new AbortController()
  const p3 = inflight.run("k2", work, { signal: sole.signal, label: "job" })
  expect(calls).toBe(2)
  sole.abort()
  await expect(p3).rejects.toMatchObject({ name: "AbortError" })
  expect(workAborted).toBe(true)
})

test("InFlight fresh: true starts a new run instead of joining an earlier in-flight call", async () => {
  const inflight = new InFlight<number>()
  let seq = 0
  const resolvers: Array<() => void> = []

  const work = () => {
    const id = ++seq
    return new Promise<number>((resolve) => resolvers.push(() => resolve(id)))
  }

  const first = inflight.run("repo", work)
  const fresh = inflight.run("repo", work, { fresh: true })
  const follower = inflight.run("repo", work)
  expect(seq).toBe(2)

  resolvers[0]!()
  resolvers[1]!()
  expect(await first).toBe(1)
  expect(await fresh).toBe(2)
  expect(await follower).toBe(2)
})

test("untilAborted rejects immediately with AbortError when signal aborts", async () => {
  const ac = new AbortController()
  const never = new Promise<string>(() => {})
  const raced = untilAborted(never, ac.signal, "read")
  ac.abort()
  await expect(raced).rejects.toMatchObject({ name: "AbortError", message: "read was aborted." })
})
