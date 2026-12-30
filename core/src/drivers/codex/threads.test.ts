import { expect, jest, test } from "bun:test"
import type { DriverThreads } from "../../engine/driver"
import { RpcError } from "../../platform/json-rpc"
import { fakeAppServer } from "./test-app-server"
import { AppServer } from "./server"
import { codexThreads } from "./threads"

const DIR = "/Users/ada/project"
const THREAD = "01a0d5eb-f0c0-7481-a417-5e8871805cbc"

const userMessage = (id: string, clientId: string | null, text: string, extra: object = {}) => ({ type: "userMessage", id, clientId, content: [{ type: "text", text, text_elements: [] }], ...extra })
const turn = (id: string, status: string, items: object[], extra: object = {}) => ({ id, items, itemsView: "full", status, error: null, startedAt: 1790295404, completedAt: 1790295409, durationMs: 4289, ...extra })

const TURNS = [
  turn("turn-1", "completed", [
    userMessage("u1", "comet-1", "Run the tests", { startedAtMs: 1790295404100 }),
    { type: "agentMessage", id: "msg_1", text: "All pass.", phase: "final_answer", completedAtMs: 1790295409000 },
  ]),
  turn("turn-2", "interrupted", [
    userMessage("u2", "comet-2", "Refactor it"),
    { type: "commandExecution", id: "exec-1", command: "/bin/zsh -lc 'npm test'", status: "completed", aggregatedOutput: "ok", exitCode: 0 },
    userMessage("u3", null, "Stop that", { startedAtMs: 1790295406000 }),
  ]),
  turn("turn-3", "failed", [userMessage("u4", null, "", { content: [{ type: "image", url: "data:image/png;base64,iVBOR" }] })], { error: { message: "Usage limit" }, durationMs: null }),
  turn("turn-4", "inProgress", [userMessage("u5", "comet-5", "Still going")]),
]

function turnPages({ cursor, sortDirection }: { cursor?: string; sortDirection?: string }) {
  const newest = sortDirection === "desc" ? TURNS.toReversed() : TURNS
  const start = Number(cursor ?? 0)
  return { data: newest.slice(start, start + 2), nextCursor: start + 2 < newest.length ? String(start + 2) : null, backwardsCursor: null }
}

function setup() {
  const codex = fakeAppServer()
  codex.answer("thread/read", { thread: { id: THREAD, turns: TURNS } })
  codex.answer("thread/turns/list", turnPages)
  codex.answer("thread/unsubscribe", { status: "unsubscribed" })
  const server = new AppServer(codex.launch)
  return { codex, server, threads: codexThreads(server) }
}

test("rebuilds a thread from Codex's turns, with the ids Comet gave its messages", async () => {
  const { codex, threads } = setup()
  const items = await threads.history(DIR, THREAD)
  expect(codex.sent("thread/read")).toEqual([{ threadId: THREAD, includeTurns: true }])
  expect(items).toEqual([
    { type: "user", id: "comet-1", text: "Run the tests", at: 1790295404100 },
    { type: "text", id: "msg_1", text: "All pass.", done: true, at: 1790295409000 },
    { type: "result", id: "result:comet-1", durationMs: 4289, isError: false },
    { type: "user", id: "comet-2", text: "Refactor it", at: 1790295404000 },
    { type: "tool", id: "exec-1", name: "Bash", summary: "npm test", result: { output: "ok", isError: false }, kind: "command", label: "Ran npm" },
    { type: "user", id: "u3", text: "Stop that", at: 1790295406000, steered: true },
    { type: "result", id: "result:comet-2", durationMs: 4289, isError: false, stopped: true },
    { type: "user", id: "u4", text: "", images: [{ mediaType: "image/png", data: "iVBOR" }], at: 1790295404000 },
    { type: "error", id: "error:turn-3", message: "Usage limit" },
    { type: "result", id: "result:u4", durationMs: 5000, isError: true },
    { type: "user", id: "comet-5", text: "Still going", at: 1790295404000 },
  ])
})

test("says when a thread last changed, to the end of the second Codex names, without reading its turns", async () => {
  const { codex, threads } = setup()
  codex.answer("thread/read", { thread: { id: THREAD, updatedAt: 1794213133, turns: [] } })
  expect(await threads.changedAt!(DIR, THREAD)).toEqual({ stamp: "1794213133", at: 1794213133999 })
  expect(codex.sent("thread/read")).toEqual([{ threadId: THREAD, includeTurns: false }])
})

test.each([
  ["when a thread last changed", (threads: DriverThreads) => threads.changedAt!(DIR, THREAD)],
  ["a thread's turns within a limit", (threads: DriverThreads) => threads.history(DIR, THREAD, 5_000)],
] as const)("gives up on %s if Codex does not say, and leaves Codex running", async (_, ask) => {
  const { codex, threads, server } = setup()
  codex.answer("thread/read", () => new Promise(() => {}))
  await server.version()
  jest.useFakeTimers()
  let failure: Error | undefined
  try {
    ask(threads).catch((error: Error) => (failure = error))
    for (let i = 0; i < 20 && codex.sent("thread/read").length === 0; i++) await Promise.resolve()
    await Promise.resolve()
    jest.advanceTimersByTime(5_000)
    for (let i = 0; i < 20 && !failure; i++) await Promise.resolve()
    expect(failure?.message).toBe("Codex did not answer thread/read in 5 seconds.")
    expect(codex.running).toBe(1)
  } finally {
    jest.useRealTimers()
  }
})

test("lists a project's threads by name, else by first line, newest first", async () => {
  const { codex, threads } = setup()
  codex.answer("thread/list", {
    data: [
      { id: "a", name: "Fix login", preview: "Fix it", updatedAt: 1794213133, cwd: DIR, gitInfo: { sha: "36395a", branch: "main", originUrl: null } },
      { id: "b", name: null, preview: "  Act as the reviewer\nfor this task", updatedAt: 1794207729, cwd: `${DIR}-tree`, gitInfo: null },
    ],
    nextCursor: null,
  })
  expect(await threads.list([DIR, `${DIR}-tree`])).toEqual([
    { id: "a", title: "Fix login", branch: "main", dir: DIR, updatedAt: 1794213133000 },
    { id: "b", title: "Act as the reviewer", dir: `${DIR}-tree`, updatedAt: 1794207729000 },
  ])
  expect(codex.sent("thread/list")).toEqual([{ cwd: [DIR, `${DIR}-tree`], limit: 200, sortKey: "updated_at" }])
})

test("reads the pages of the thread list only up to its limit", async () => {
  const { codex, threads } = setup()
  let page = 0
  codex.answer("thread/list", () => {
    const from = page++ * 100
    return { data: Array.from({ length: 100 }, (_, i) => ({ id: `t${from + i}`, name: "T", preview: "", updatedAt: 1, cwd: DIR, gitInfo: null })), nextCursor: `p${page}` }
  })
  expect((await threads.list([DIR])).map((t) => t.id)).toEqual(Array.from({ length: 200 }, (_, i) => `t${i}`))
  expect(codex.sent("thread/list").map((params) => (params as { cursor?: string }).cursor)).toEqual([undefined, "p1"])
})

test("renames and deletes a thread", async () => {
  const { codex, threads } = setup()
  codex.answer("thread/name/set", {})
  codex.answer("thread/delete", {})
  await threads.rename!(DIR, THREAD, "New name")
  await threads.delete!(DIR, THREAD)
  expect(codex.sent("thread/name/set")).toEqual([{ threadId: THREAD, name: "New name" }])
  expect(codex.sent("thread/delete")).toEqual([{ threadId: THREAD }])
})

test("forks a thread through the turn of a message, and names the copy", async () => {
  const { codex, threads } = setup()
  codex.answer("thread/fork", { thread: { id: "copy" } })
  codex.answer("thread/name/set", {})
  expect(await threads.fork!(DIR, THREAD, { title: "Fork of tests", messageId: "comet-2" })).toBe("copy")
  expect(codex.sent("thread/fork")).toEqual([{ threadId: THREAD, lastTurnId: "turn-2", excludeTurns: true }])
  const page = { threadId: THREAD, itemsView: "full", sortDirection: "desc", limit: 20 }
  expect(codex.sent("thread/turns/list")).toEqual([page, { ...page, cursor: "2" }])
  expect(codex.sent("thread/read")).toEqual([])
  expect(codex.sent("thread/name/set")).toEqual([{ threadId: "copy", name: "Fork of tests" }])
  await threads.fork!(DIR, THREAD, { title: "Whole" })
  expect(codex.sent("thread/fork")[1]).toEqual({ threadId: THREAD, excludeTurns: true })
  expect(codex.sent("thread/unsubscribe")).toEqual([{ threadId: "copy" }, { threadId: "copy" }])
})

test("rewinds to before a message's turn, and leaves a thread rewound to its first message empty", async () => {
  const { codex, threads } = setup()
  codex.answer("thread/resume", { thread: { id: THREAD } })
  codex.answer("thread/revert", { thread: { id: THREAD } })
  expect(await threads.rewind!(DIR, THREAD, "comet-1")).toEqual({ empty: true })
  expect(codex.sent("thread/revert")).toEqual([])
  const listed = codex.sent("thread/turns/list").length
  expect(await threads.rewind!(DIR, THREAD, "u4")).toEqual({ empty: false })
  expect(codex.sent("thread/turns/list")).toHaveLength(listed + 1)
  expect(codex.sent("thread/resume")).toEqual([{ threadId: THREAD, cwd: DIR, excludeTurns: true }])
  expect(codex.sent("thread/revert")).toEqual([{ threadId: THREAD, beforeTurnId: "turn-3" }])
  expect(codex.sent("thread/unsubscribe")).toEqual([{ threadId: THREAD }])
  expect(await threads.rewind!(DIR, THREAD, "nope").catch((error: Error) => error.message)).toBe("Codex has no such message in the thread.")
  expect(await threads.rewind!(DIR, THREAD, "msg_1").catch((error: Error) => error.message)).toBe("Codex has no such message in the thread.")
})

test.each(["thread/fork", "thread/resume"])("a fork or a rewind unarchives a thread archived elsewhere, through %s", async (method) => {
  const { codex, threads } = setup()
  let tries = 0
  codex.answer(method, () => {
    if (tries++ === 0) throw new RpcError(`session ${THREAD} is archived`, -32600)
    return { thread: { id: method === "thread/fork" ? "copy" : THREAD } }
  })
  codex.answer("thread/unarchive", { thread: { id: THREAD } })
  codex.answer("thread/name/set", {})
  codex.answer("thread/revert", { thread: { id: THREAD } })
  if (method === "thread/fork") expect(await threads.fork!(DIR, THREAD, { title: "Copy" })).toBe("copy")
  else expect(await threads.rewind!(DIR, THREAD, "u4")).toEqual({ empty: false })
  expect(codex.sent("thread/unarchive")).toEqual([{ threadId: THREAD }])
  expect(codex.sent(method)).toHaveLength(2)
})

test("a rewind waits until Codex has closed a thread a session just let go of", async () => {
  const { codex, threads, server } = setup()
  codex.answer("thread/resume", { thread: { id: THREAD } })
  codex.answer("thread/revert", { thread: { id: THREAD } })
  await server.unsubscribe(THREAD)
  const rewound = threads.rewind!(DIR, THREAD, "u4")
  await Bun.sleep(20)
  expect(codex.sent("thread/resume")).toEqual([])
  codex.notify("thread/closed", { threadId: THREAD })
  expect(await rewound).toEqual({ empty: false })
  codex.answer("thread/resume", { thread: { id: THREAD } })
  const resumed = server.reopen("thread/resume", { threadId: THREAD })
  await Bun.sleep(20)
  expect(codex.sent("thread/resume")).toHaveLength(1)
  codex.notify("thread/closed", { threadId: THREAD })
  await resumed
})

test("unsubscribes a forked or rewound thread even when naming or reverting fails, and skips unsubscribe when resume fails or rewinding the first turn", async () => {
  const forkFail = setup()
  forkFail.codex.answer("thread/fork", { thread: { id: "copy-fail" } })
  forkFail.codex.answer("thread/name/set", () => {
    throw new Error("rename failed")
  })
  await expect(forkFail.threads.fork!(DIR, THREAD, { title: "Fork" })).rejects.toThrow("rename failed")
  expect(forkFail.codex.sent("thread/unsubscribe")).toEqual([{ threadId: "copy-fail" }])

  const rewindFail = setup()
  rewindFail.codex.answer("thread/resume", { thread: { id: THREAD } })
  rewindFail.codex.answer("thread/revert", () => {
    throw new Error("revert failed")
  })
  await expect(rewindFail.threads.rewind!(DIR, THREAD, "u4")).rejects.toThrow("revert failed")
  expect(rewindFail.codex.sent("thread/unsubscribe")).toEqual([{ threadId: THREAD }])

  const resumeFail = setup()
  resumeFail.codex.answer("thread/resume", () => {
    throw new Error("resume failed")
  })
  await expect(resumeFail.threads.rewind!(DIR, THREAD, "u4")).rejects.toThrow("resume failed")
  await expect(resumeFail.threads.rewind!(DIR, THREAD, "comet-1")).resolves.toEqual({ empty: true })
  expect(resumeFail.codex.sent("thread/unsubscribe")).toEqual([])
})

test("unsubscribes a late rewind resume only when the thread is still unowned", async () => {
  const { codex, threads, server } = setup()
  let finish!: (value: unknown) => void
  codex.answer("thread/resume", () => new Promise((resolve) => (finish = resolve)))
  server.own("other", { notify: () => {}, request: () => undefined, lost: () => {} })
  await server.version()

  jest.useFakeTimers()
  let err: Error | undefined
  try {
    const rewinding = threads.rewind!(DIR, THREAD, "u4").catch((e: Error) => (err = e))
    for (let i = 0; i < 40 && codex.sent("thread/resume").length === 0; i++) await Promise.resolve()
    await Promise.resolve()
    jest.advanceTimersByTime(2 * 60_000)
    await rewinding
  } finally {
    jest.useRealTimers()
  }
  expect(err?.message).toContain("did not answer thread/resume")
  finish({ thread: { id: THREAD } })
  await Bun.sleep(15)
  expect(codex.sent("thread/unsubscribe")).toEqual([{ threadId: THREAD }])
})
