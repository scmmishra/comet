import { afterEach, beforeEach, expect, jest, test } from "bun:test"
import type { CoreUpdate } from "@comet/protocol"
import { watchReleases } from "./releases"

const HOUR = 3_600_000
const release = (tag_name: unknown, more: object = {}) => ({ tag_name, draft: false, prerelease: false, ...more })
const page = (version: string): CoreUpdate => ({ version, url: `https://github.com/scmmishra/comet/releases/tag/v${version}` })

beforeEach(() => jest.useFakeTimers())
afterEach(() => { stop?.(); stop = undefined; jest.useRealTimers() })

let stop: (() => void) | undefined
const settle = async () => { for (let i = 0; i < 20; i++) await Promise.resolve() }

function watch(answer: () => Response | Promise<Response>) {
  const world = { answer, now: 0, asked: [] as { url: string; init: RequestInit }[], said: [] as (CoreUpdate | undefined)[] }
  stop = watchReleases("0.7.1", (update) => world.said.push(update), {
    url: "http://releases.test/latest", now: () => world.now,
    fetcher: async (url, init) => { world.asked.push({ url, init }); return world.answer() },
  })
  return { world, pass: async (hours: number) => { for (let i = 0; i < hours; i++) { world.now += HOUR; jest.advanceTimersByTime(HOUR); await settle() } } }
}

test("names a newer release with its page, and sends nothing about the user", async () => {
  const { world } = watch(() => Response.json(release("v0.8.0")))
  await settle()
  expect(world.said).toEqual([page("0.8.0")])
  expect(world.asked.map((a) => [a.url, a.init.headers])).toEqual([["http://releases.test/latest", { accept: "application/vnd.github+json", "user-agent": "Comet" }]])
})

test("says nothing for a release that is not newer, not out, or not one", async () => {
  const answers = [
    () => Response.json(release("v0.7.1")),
    () => Response.json(release("v0.7.0")),
    () => Response.json(release("v0.8.0", { draft: true })),
    () => Response.json(release("v0.8.0", { prerelease: true })),
    () => Response.json(release("v0.8.0-beta.1")),
    () => Response.json(release("latest")),
    () => Response.json(release("v0.8.0/../../evil")),
    () => Response.json(release(8)),
    () => Response.json(null),
    () => Response.json([]),
    () => new Response("<html>"),
    () => Response.json(release("v0.8.0"), { status: 403 }),
    () => { throw new Error("offline") },
  ]
  for (const [i, answer] of answers.entries()) {
    const { world } = watch(answer)
    await settle()
    expect({ i, asked: world.asked.length, said: world.said }).toEqual({ i, asked: 1, said: [] })
    stop!()
  }
})

test("asks once a day, and says only what changed", async () => {
  const { world, pass } = watch(() => Response.json(release("v0.7.1")))
  await settle()
  await pass(23)
  expect(world.asked).toHaveLength(1)
  world.answer = () => Response.json(release("v0.8.0"))
  await pass(1)
  expect([world.asked.length, world.said]).toEqual([2, [page("0.8.0")]])
  await pass(24)
  expect([world.asked.length, world.said]).toEqual([3, [page("0.8.0")]])
  world.answer = () => Response.json(release("v0.7.1"))
  await pass(24)
  expect(world.said).toEqual([page("0.8.0"), undefined])
  stop!()
  await pass(48)
  expect(world.asked).toHaveLength(4)
})

test("tries again in an hour when a check fails, and keeps what it knew", async () => {
  const { world, pass } = watch(() => { throw new Error("offline") })
  await settle()
  world.answer = () => Response.json(release("v0.8.0"))
  await pass(1)
  expect([world.asked.length, world.said]).toEqual([2, [page("0.8.0")]])
  world.answer = () => new Response("", { status: 500 })
  await pass(24)
  expect([world.asked.length, world.said]).toEqual([3, [page("0.8.0")]])
})

test("gives up on a server that does not answer, and drops an answer that comes after the core stopped", async () => {
  jest.useRealTimers()
  const signals: AbortSignal[] = [], said: unknown[] = []
  const hangs = (_: string, { signal }: RequestInit) => new Promise<Response>((_, reject) => { signals.push(signal!); signal!.addEventListener("abort", () => reject(signal!.reason)) })
  watchReleases("0.7.1", (update) => said.push(update), { url: "http://releases.test", fetcher: hangs, timeoutMs: 20 })
  await Bun.sleep(60)
  expect(signals.map((s) => s.reason?.name)).toEqual(["TimeoutError"])

  const late = Promise.withResolvers<Response>()
  watchReleases("0.7.1", (update) => said.push(update), { url: "http://releases.test", fetcher: () => late.promise })()
  late.resolve(Response.json(release("v0.8.0")))
  await Bun.sleep(5)
  expect(said).toEqual([])
})
