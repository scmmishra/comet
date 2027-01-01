import { expect, jest, test } from "bun:test"
import { until } from "../../test-support"
import { RpcError } from "../../platform/json-rpc"
import { fakeAppServer } from "./test-app-server"
import { AppServer } from "./server"

const IGNORED = ["turn/diff/updated", "item/commandExecution/outputDelta", "item/fileChange/outputDelta", "item/reasoning/summaryTextDelta", "item/reasoning/summaryPartAdded", "item/reasoning/textDelta", "item/plan/delta"]

test("starts one app-server on the first request, greets it, and shares it", async () => {
  const codex = fakeAppServer()
  codex.answer("account/read", { account: null, requiresOpenaiAuth: true })
  const server = new AppServer(codex.launch)
  expect(codex.launches).toBe(0)
  await Promise.all([server.request("account/read", { refreshToken: false }), server.version()])
  expect(codex.launches).toBe(1)
  expect(codex.sent("initialize")).toEqual([{ clientInfo: { name: "comet", title: "Comet", version: expect.any(String) }, capabilities: { experimentalApi: true, optOutNotificationMethods: IGNORED } }])
  expect(codex.sent("initialized")).toEqual([undefined])
  expect(await server.version()).toBe("0.167.0")
})

test("sends a thread's messages to its owner, and the rest to listeners", async () => {
  const codex = fakeAppServer()
  const server = new AppServer(codex.launch)
  await server.version()
  const heard: string[] = []
  const release = server.own("t1", { notify: (method) => void heard.push(`t1 ${method}`), request: () => Promise.resolve({ decision: "accept" }), lost: () => {} })
  server.on("account/rateLimits/updated", () => void heard.push("limits"))
  codex.notify("turn/started", { threadId: "t1", turn: { id: "u1" } })
  codex.notify("turn/started", { threadId: "t2", turn: { id: "u2" } })
  codex.notify("account/rateLimits/updated", { rateLimits: {} })
  codex.ask(0, "item/commandExecution/requestApproval", { threadId: "t1", itemId: "i1" })
  codex.ask(1, "item/commandExecution/requestApproval", { threadId: "t2", itemId: "i2" })
  await until(() => codex.reply(0) !== undefined && codex.reply(1) !== undefined)
  expect(heard).toEqual(["t1 turn/started", "limits"])
  expect(codex.reply(0)).toEqual({ id: 0, result: { decision: "accept" } })
  expect(codex.reply(1)).toEqual({ id: 1, error: { code: -32601, message: "Comet does not handle that request." } })
  release()
  codex.notify("turn/started", { threadId: "t1", turn: { id: "u3" } })
  await Bun.sleep(20)
  expect(heard).toHaveLength(2)
})

test("routes Codex's older approvals by their conversation, and refuses a request about no thread", async () => {
  const codex = fakeAppServer()
  const server = new AppServer(codex.launch)
  await server.version()
  server.own("t1", { notify: () => {}, request: (method) => Promise.resolve({ method }), lost: () => {} })
  codex.ask(0, "execCommandApproval", { conversationId: "t1", callId: "c1" })
  codex.ask(1, "item/tool/requestUserInput", undefined as never)
  await until(() => codex.reply(0) !== undefined && codex.reply(1) !== undefined)
  expect(codex.reply(0)).toEqual({ id: 0, result: { method: "execCommandApproval" } })
  expect(codex.reply(1)).toEqual({ id: 1, error: { code: -32601, message: "Comet does not handle that request." } })
})

test("passes a notification with no params to its listeners, and stops once a listener is released", async () => {
  const codex = fakeAppServer()
  const server = new AppServer(codex.launch)
  await server.version()
  let heard = 0
  const off = server.on("skills/changed", () => void heard++)
  codex.notify("skills/changed", undefined as never)
  await until(() => heard === 1)
  off()
  codex.notify("skills/changed", {})
  await Bun.sleep(20)
  expect(heard).toBe(1)
})

test("keeps a thread with the owner that claimed it last, when an earlier owner releases it", async () => {
  const codex = fakeAppServer()
  const server = new AppServer(codex.launch)
  await server.version()
  const heard: string[] = []
  const owner = (name: string) => ({ notify: () => void heard.push(name), request: () => undefined, lost: () => {} })
  const releaseFirst = server.own("t1", owner("first"))
  server.own("t1", owner("second"))
  releaseFirst()
  codex.notify("turn/started", { threadId: "t1", turn: { id: "u1" } })
  await until(() => heard.length > 0)
  expect(heard).toEqual(["second"])
})

test("tells each owner once the app-server ends, and starts a new one on the next request", async () => {
  const codex = fakeAppServer()
  const server = new AppServer(codex.launch)
  await server.version()
  const lost: string[] = []
  const owner = { notify: () => {}, request: () => undefined, lost: (error: Error) => void lost.push(error.message) }
  server.own("t1", owner)
  server.own("child", owner)
  codex.hangUp()
  await until(() => lost.length > 0)
  expect(lost).toEqual(["The agent's process ended."])
  await server.version()
  expect(codex.launches).toBe(2)
})

test("tells each owner when Comet closes the app-server, and refuses to start another after close", async () => {
  const codex = fakeAppServer()
  new AppServer(codex.launch).close()
  const server = new AppServer(codex.launch)
  await server.version()
  const lost: string[] = []
  server.own("t1", { notify: () => {}, request: () => undefined, lost: (error: Error) => void lost.push(error.message) })
  server.close()
  expect(lost).toEqual(["The connection was closed."])
  expect(codex.running).toBe(0)
  await expect(server.version()).rejects.toThrow("The connection was closed.")
  expect(codex.launches).toBe(1)
})

test("runs a Codex whose user agent names no version", async () => {
  const codex = fakeAppServer()
  codex.answer("initialize", { userAgent: "" })
  expect(await new AppServer(codex.launch).version()).toBeUndefined()
})

test("closes an app-server that never answers initialize after 30 seconds, and starts a new one on the next request", async () => {
  const codex = fakeAppServer()
  codex.answer("initialize", () => new Promise(() => {}))
  const server = new AppServer(codex.launch)
  jest.useFakeTimers()
  let failure: Error | undefined
  try {
    const waiting = [server.version(), server.request("account/read")].map((call) => call.catch((error: Error) => (failure = error)))
    await Promise.resolve()
    jest.advanceTimersByTime(30_000 - 1)
    expect(failure).toBeUndefined()
    jest.advanceTimersByTime(1)
    await Promise.all(waiting)
  } finally {
    jest.useRealTimers()
  }
  expect(failure?.message).toBe("Codex did not answer its first message in 30 seconds, so Comet stopped it. The next request starts it again.")
  expect(codex.launches).toBe(1)
  expect(codex.running).toBe(0)
  codex.answer("initialize", { userAgent: "comet/0.167.0 (Mac OS 26.6.2; arm64)" })
  expect(await server.version()).toBe("0.167.0")
  expect(codex.launches).toBe(2)
})

test("an app-server that answers initialize in time is not closed", async () => {
  const codex = fakeAppServer()
  const server = new AppServer(codex.launch)
  jest.useFakeTimers()
  try {
    await server.version()
    jest.advanceTimersByTime(60_000)
  } finally {
    jest.useRealTimers()
  }
  expect(await server.version()).toBe("0.167.0")
  expect(codex.launches).toBe(1)
})

test("closes an app-server that answers initialize with an error, so the next request leaves one running, not two", async () => {
  const codex = fakeAppServer()
  codex.answer("initialize", () => {
    throw new Error("Codex could not start.")
  })
  const server = new AppServer(codex.launch)
  await expect(server.version()).rejects.toThrow("Codex could not start.")
  expect(codex.running).toBe(0)
  codex.answer("initialize", { userAgent: "comet/0.167.0 (Mac OS 26.6.2; arm64)" })
  expect(await server.version()).toBe("0.167.0")
  expect(codex.launches).toBe(2)
  expect(codex.running).toBe(1)
  server.close()
  expect(codex.running).toBe(0)
})

test.each(["thread/start", "thread/resume", "turn/start", "config/read"])("closes an idle unowned app-server that does not answer %s in 2 minutes, and starts a new one", async (method) => {
  const codex = fakeAppServer()
  codex.answer(method, () => new Promise(() => {}))
  const server = new AppServer(codex.launch)
  await server.version()
  jest.useFakeTimers()
  let failure: Error | undefined
  try {
    const waiting = server.request(method, { threadId: "t1" }).catch((error: Error) => (failure = error))
    for (let i = 0; i < 20 && codex.sent(method).length === 0; i++) await Promise.resolve()
    await Promise.resolve()
    expect(codex.sent(method)).toHaveLength(1)
    jest.advanceTimersByTime(2 * 60_000 - 1)
    expect(failure).toBeUndefined()
    jest.advanceTimersByTime(1)
    await waiting
  } finally {
    jest.useRealTimers()
  }
  const said = `Codex did not answer ${method} in 2 minutes, so Comet stopped it. The next request starts it again.`
  expect(failure?.message).toBe(said)
  expect(codex.running).toBe(0)
  await server.version()
  expect(codex.launches).toBe(2)
})

test.each(["thread/start", "thread/resume", "turn/start", "config/read"])("fails only the slow %s request when another tab owns the app-server or another request is running", async (method) => {
  const codex = fakeAppServer()
  codex.answer(method, () => new Promise(() => {}))
  codex.answer("account/read", { account: null, requiresOpenaiAuth: false })
  const server = new AppServer(codex.launch)
  await server.version()
  const lost: string[] = []
  server.own("t1", { notify: () => {}, request: () => undefined, lost: (error: Error) => void lost.push(error.message) })
  jest.useFakeTimers()
  let failure: Error | undefined
  try {
    const waiting = server.request(method, { threadId: "t2" }).catch((error: Error) => (failure = error))
    for (let i = 0; i < 20 && codex.sent(method).length === 0; i++) await Promise.resolve()
    await Promise.resolve()
    expect(codex.sent(method)).toHaveLength(1)
    jest.advanceTimersByTime(2 * 60_000 - 1)
    expect(failure).toBeUndefined()
    jest.advanceTimersByTime(1)
    await waiting
  } finally {
    jest.useRealTimers()
  }
  expect(failure?.message).toBe(`Codex did not answer ${method} in 2 minutes.`)
  expect(lost).toEqual([])
  expect(codex.running).toBe(1)
  expect(codex.launches).toBe(1)
  expect(await server.request("account/read")).toEqual({ account: null, requiresOpenaiAuth: false })
})

test("restarts a hung app-server on timeout when the caller is the sole owner, and keeps it alive when another owner shares it", async () => {
  const codex = fakeAppServer()
  codex.answer("turn/start", () => new Promise(() => {}))
  const server = new AppServer(codex.launch)
  await server.version()
  const lost1: string[] = []
  const owner1 = { notify: () => {}, request: () => undefined, lost: (e: Error) => void lost1.push(e.message) }
  const release1 = server.own("t1", owner1)

  jest.useFakeTimers()
  let soleError: Error | undefined
  try {
    const req = server.request("turn/start", { threadId: "t1" }, { owner: owner1 }).catch((e: Error) => (soleError = e))
    for (let i = 0; i < 20 && codex.sent("turn/start").length === 0; i++) await Promise.resolve()
    await Promise.resolve()
    jest.advanceTimersByTime(2 * 60_000)
    await req
  } finally {
    jest.useRealTimers()
  }
  expect(soleError?.message).toBe("Codex did not answer turn/start in 2 minutes, so Comet stopped it. The next request starts it again.")
  expect(lost1).toEqual([soleError!.message])
  expect(codex.running).toBe(0)
  release1()

  await server.version()
  expect(codex.launches).toBe(2)
  const lost2: string[] = []
  const owner2 = { notify: () => {}, request: () => undefined, lost: (e: Error) => void lost2.push(e.message) }
  server.own("t1", owner1)
  server.own("t2", owner2)
  jest.useFakeTimers()
  let sharedError: Error | undefined
  try {
    const req = server.request("turn/start", { threadId: "t1" }, { owner: owner1 }).catch((e: Error) => (sharedError = e))
    for (let i = 0; i < 20 && codex.sent("turn/start").length === 1; i++) await Promise.resolve()
    await Promise.resolve()
    jest.advanceTimersByTime(2 * 60_000)
    await req
  } finally {
    jest.useRealTimers()
  }
  expect(sharedError?.message).toBe("Codex did not answer turn/start in 2 minutes.")
  expect(lost2).toEqual([])
  expect(codex.running).toBe(1)
  expect(codex.launches).toBe(2)
})

test("keeps an unowned app-server alive on a slow request while another request is in flight", async () => {
  const codex = fakeAppServer()
  let finishRead!: (value: unknown) => void
  codex.answer("thread/read", () => new Promise((resolve) => (finishRead = resolve)))
  codex.answer("turn/start", () => new Promise(() => {}))
  const server = new AppServer(codex.launch)
  await server.version()
  jest.useFakeTimers()
  let failure: Error | undefined
  let readDone: unknown
  try {
    const other = server.request("thread/read", { threadId: "t1" }).then((r) => (readDone = r))
    const slow = server.request("turn/start", { threadId: "t2" }).catch((error: Error) => (failure = error))
    for (let i = 0; i < 20 && codex.sent("turn/start").length === 0; i++) await Promise.resolve()
    await Promise.resolve()
    expect(codex.sent("turn/start")).toHaveLength(1)
    jest.advanceTimersByTime(2 * 60_000)
    await slow
    expect(failure?.message).toBe("Codex did not answer turn/start in 2 minutes.")
    expect(codex.running).toBe(1)
    expect(readDone).toBeUndefined()
    finishRead({ thread: { id: "t1" } })
    await other
    expect(readDone).toEqual({ thread: { id: "t1" } })
  } finally {
    jest.useRealTimers()
  }
})

test("waits as long as Codex takes for a request with no deadline", async () => {
  const codex = fakeAppServer()
  codex.answer("thread/read", () => new Promise(() => {}))
  const server = new AppServer(codex.launch)
  await server.version()
  jest.useFakeTimers()
  let failure: Error | undefined
  try {
    void server.request("thread/read", { threadId: "t1" }).catch((error: Error) => (failure = error))
    await Promise.resolve()
    jest.advanceTimersByTime(60 * 60_000)
  } finally {
    jest.useRealTimers()
  }
  expect(failure).toBeUndefined()
  expect(codex.running).toBe(1)
})

const archived = (id: string) => [`session ${id} is archived`, `session ${id} is archived. Run \`codex unarchive ${id}\` to unarchive it first.`]

test.each(["thread/resume", "thread/fork"] as const)("%s unarchives a thread archived elsewhere and tries once more", async (method) => {
  for (const words of archived("t1")) {
    const codex = fakeAppServer()
    let tries = 0
    codex.answer(method, () => {
      if (tries++ === 0) throw new RpcError(words, -32600)
      return { thread: { id: "t1" } }
    })
    codex.answer("thread/unarchive", { thread: { id: "t1" } })
    const server = new AppServer(codex.launch)
    expect(await server.reopen(method, { threadId: "t1", cwd: "/p" })).toEqual({ thread: { id: "t1" } })
    expect(codex.sent("thread/unarchive")).toEqual([{ threadId: "t1" }])
    expect(codex.sent(method)).toEqual([
      { threadId: "t1", cwd: "/p" },
      { threadId: "t1", cwd: "/p" },
    ])
  }
})

test("a thread still archived after it was unarchived fails, and other answers fail as they are", async () => {
  const codex = fakeAppServer()
  codex.answer("thread/resume", () => {
    throw new RpcError("session t1 is archived", -32600)
  })
  codex.answer("thread/unarchive", { thread: { id: "t1" } })
  const server = new AppServer(codex.launch)
  await expect(server.reopen("thread/resume", { threadId: "t1" })).rejects.toThrow("session t1 is archived")
  expect(codex.sent("thread/resume")).toHaveLength(2)
  expect(codex.sent("thread/unarchive")).toHaveLength(1)
  for (const words of ["session t2 is archived", "session t1 is archived for good"]) {
    codex.answer("thread/resume", () => {
      throw new RpcError(words, -32600)
    })
    await expect(server.reopen("thread/resume", { threadId: "t1" })).rejects.toThrow(words)
  }
  expect(codex.sent("thread/unarchive")).toHaveLength(1)
})

const closing = (id: string) => new RpcError(`thread ${id} is closing; retry thread/resume after the thread is closed`, -32600)

test("a resume after an unsubscribe waits until Codex has closed the thread", async () => {
  const codex = fakeAppServer()
  codex.answer("thread/unsubscribe", { status: "unsubscribed" })
  codex.answer("thread/resume", { thread: { id: "t1" } })
  const server = new AppServer(codex.launch)
  await server.unsubscribe("t1")
  const resumed = server.reopen("thread/resume", { threadId: "t1" })
  await Bun.sleep(20)
  expect(codex.sent("thread/resume")).toEqual([])
  codex.notify("thread/closed", { threadId: "t1" })
  expect(await resumed).toEqual({ thread: { id: "t1" } })
  await server.reopen("thread/resume", { threadId: "t1" })
  expect(codex.sent("thread/resume")).toHaveLength(2)
})

test.each(["notLoaded", "notSubscribed"])("a resume after an unsubscribe Codex answers %s waits for nothing", async (status) => {
  const codex = fakeAppServer()
  codex.answer("thread/unsubscribe", { status })
  codex.answer("thread/resume", { thread: { id: "t1" } })
  const server = new AppServer(codex.launch)
  await server.unsubscribe("t1")
  expect(await server.reopen("thread/resume", { threadId: "t1" })).toEqual({ thread: { id: "t1" } })
})

test("a resume waits at most 10 seconds for a thread to close", async () => {
  const codex = fakeAppServer()
  codex.answer("thread/unsubscribe", { status: "unsubscribed" })
  codex.answer("thread/resume", { thread: { id: "t1" } })
  const server = new AppServer(codex.launch)
  await server.unsubscribe("t1")
  jest.useFakeTimers()
  try {
    void server.reopen("thread/resume", { threadId: "t1" })
    await Promise.resolve()
    jest.advanceTimersByTime(10_000 - 1)
    await Promise.resolve()
    expect(codex.sent("thread/resume")).toEqual([])
    jest.advanceTimersByTime(1)
  } finally {
    jest.useRealTimers()
  }
  await until(() => codex.sent("thread/resume").length === 1)
})

test("a resume Codex refuses as closing tries again once the thread has closed", async () => {
  const codex = fakeAppServer()
  let tries = 0
  codex.answer("thread/resume", () => {
    if (tries++ === 0) throw closing("t1")
    return { thread: { id: "t1" } }
  })
  const server = new AppServer(codex.launch)
  const resumed = server.reopen("thread/resume", { threadId: "t1" })
  await until(() => tries === 1)
  await Bun.sleep(20)
  expect(tries).toBe(1)
  codex.notify("thread/closed", { threadId: "t1" })
  expect(await resumed).toEqual({ thread: { id: "t1" } })
  expect(tries).toBe(2)
})

test("a resume still refused as closing on its second try fails", async () => {
  const codex = fakeAppServer()
  codex.answer("thread/resume", () => {
    throw closing("t1")
  })
  const server = new AppServer(codex.launch)
  const resumed = server.reopen("thread/resume", { threadId: "t1" }).catch((error: Error) => error)
  await until(() => codex.sent("thread/resume").length === 1)
  codex.notify("thread/closed", { threadId: "t1" })
  expect(((await resumed) as Error).message).toBe("thread t1 is closing; retry thread/resume after the thread is closed")
  expect(codex.sent("thread/resume")).toHaveLength(2)
})

test("an app-server that ends lets a resume waiting on a closing thread go on", async () => {
  const codex = fakeAppServer()
  codex.answer("thread/unsubscribe", { status: "unsubscribed" })
  codex.answer("thread/resume", { thread: { id: "t1" } })
  const server = new AppServer(codex.launch)
  await server.unsubscribe("t1")
  const resumed = server.reopen("thread/resume", { threadId: "t1" })
  codex.hangUp()
  expect(await resumed).toEqual({ thread: { id: "t1" } })
  expect(codex.launches).toBe(2)
})

test("restarts an app-server that runs an old Codex once nothing uses it, and leaves one that has work", async () => {
  const codex = fakeAppServer()
  codex.answer("account/read", { account: null, requiresOpenaiAuth: true })
  let loaded: string[] = ["thread-a"]
  codex.answer("thread/loaded/list", () => ({ data: loaded, nextCursor: null }))
  const server = new AppServer(codex.launch)
  await server.request("account/read")
  await server.request("account/read")
  expect(codex.sent("thread/loaded/list")).toEqual([])

  let finish!: () => void
  const signIn = server.whileRunning(() => new Promise<void>((resolve) => (finish = resolve)))
  await Bun.sleep(1)
  codex.upgrade()
  await server.request("account/read")
  expect(codex.sent("thread/loaded/list")).toEqual([])
  const release = server.own("thread-b", { notify() {}, request: () => undefined, lost() {} })
  finish()
  await signIn
  await server.request("account/read")
  expect(codex.sent("thread/loaded/list")).toEqual([])
  release()
  await server.request("account/read")
  expect(codex.sent("thread/loaded/list")).toHaveLength(1)
  expect(codex.launches).toBe(1)

  loaded = []
  await server.request("account/read")
  expect(codex.launches).toBe(2)
  expect(codex.running).toBe(1)
  expect(codex.sent("account/read")).toHaveLength(6)
  await server.request("account/read")
  expect(codex.sent("thread/loaded/list")).toHaveLength(2)
  expect(codex.launches).toBe(2)
})

test("closes an idle unowned app-server after idleMs once no thread is loaded, and ignores keepAlive: false for resetting the clock", async () => {
  const codex = fakeAppServer()
  let loaded: string[] = ["t1"]
  codex.answer("account/read", { account: null, requiresOpenaiAuth: false })
  codex.answer("thread/loaded/list", () => ({ data: loaded, nextCursor: null }))
  const server = new AppServer(codex.launch, "0.0.0", 60)
  await server.request("account/read")
  await Bun.sleep(90)
  expect(codex.running).toBe(1)
  expect(codex.sent("thread/loaded/list").length).toBeGreaterThanOrEqual(1)

  loaded = []
  await Bun.sleep(30)
  await server.request("account/read", undefined, { keepAlive: false })
  await until(() => codex.running === 0, 1_000)
  expect(codex.running).toBe(0)
})

test("clears a stuck closing entry after CLOSE_TIMEOUT_MS even without thread/closed and then closes idle", async () => {
  const codex = fakeAppServer()
  codex.answer("thread/unsubscribe", { status: "unsubscribed" })
  codex.answer("thread/loaded/list", { data: [], nextCursor: null })
  const server = new AppServer(codex.launch, "0.0.0", 1_000)
  jest.useFakeTimers()
  try {
    await server.unsubscribe("t1")
    jest.advanceTimersByTime(10_000)
    await Promise.resolve()
    jest.advanceTimersByTime(1_000)
    await Promise.resolve()
  } finally {
    jest.useRealTimers()
  }
  await until(() => codex.running === 0, 1_000)
  expect(codex.sent("thread/loaded/list").length).toBeGreaterThanOrEqual(1)
})

test("does not respawn an app-server when reopen is waiting in closed() during AppServer.close()", async () => {
  const codex = fakeAppServer()
  codex.answer("thread/unsubscribe", { status: "unsubscribed" })
  codex.answer("thread/resume", { thread: { id: "t1" } })
  const server = new AppServer(codex.launch)
  await server.unsubscribe("t1")
  const resumed = server.reopen("thread/resume", { threadId: "t1" })
  server.close()
  await expect(resumed).rejects.toThrow("The connection was closed.")
  expect(codex.launches).toBe(1)
  expect(codex.running).toBe(0)
})

test("closeIfUnused closes immediately when no keepAlive activity ran and skips closing when activity ran or a thread is loaded", async () => {
  const unused = fakeAppServer()
  unused.answer("account/read", { account: null, requiresOpenaiAuth: true })
  unused.answer("thread/loaded/list", { data: [], nextCursor: null })
  const unusedServer = new AppServer(unused.launch)
  await unusedServer.version()
  await unusedServer.request("account/read", undefined, { keepAlive: false })
  unusedServer.closeIfUnused()
  expect(unused.running).toBe(0)
  expect(unused.sent("thread/loaded/list")).toEqual([])

  const used = fakeAppServer()
  let loaded: string[] = ["t1"]
  used.answer("account/read", { account: null, requiresOpenaiAuth: false })
  used.answer("thread/loaded/list", () => ({ data: loaded, nextCursor: null }))
  const usedServer = new AppServer(used.launch)
  await usedServer.request("account/read")
  usedServer.closeIfUnused()
  await until(() => used.sent("thread/loaded/list").length === 1)
  await Bun.sleep(20)
  expect(used.running).toBe(1)

  loaded = []
  usedServer.closeIfUnused()
  await until(() => used.running === 0, 1_000)
  expect(used.running).toBe(0)
})
