import { expect, test } from "bun:test"
import { memoryTransport } from "./memory-transport"
import { until } from "../test-support"
import { JsonRpc, RpcError, type LateSettlement } from "./json-rpc"

function peer() {
  const written: Record<string, unknown>[] = []
  return { ...memoryTransport((line) => void written.push(JSON.parse(line))), written }
}

const noHandlers = { notification: () => {}, request: () => null, closed: () => {} }

test("answers a request with the peer's result, and fails it with the peer's error", async () => {
  const { transport, written, say } = peer()
  const rpc = new JsonRpc(transport, noHandlers, { versioned: false })
  const listed = rpc.request("model/list", { limit: 2 })
  const broken = rpc.request("thread/read")
  expect(written).toEqual([{ id: 1, method: "model/list", params: { limit: 2 } }, { id: 2, method: "thread/read" }])
  say({ id: 2, error: { code: -32600, message: "No such thread" } })
  say({ id: 1, result: { data: [] } })
  expect(await listed).toEqual({ data: [] })
  const error = await broken.catch((caught) => caught)
  expect(error).toBeInstanceOf(RpcError)
  expect(error).toMatchObject({ message: "No such thread", code: -32600 })
})

test("adds the reason a peer puts in its error's data to the message, and keeps the peer's own message apart", async () => {
  const { transport, say } = peer()
  const rpc = new JsonRpc(transport, noHandlers, { versioned: true })
  let id = 0
  const failed = async (data: unknown, message = "Internal error") => {
    const answer = rpc.request("authenticate")
    say({ jsonrpc: "2.0", id: ++id, error: { code: -32603, message, data } })
    const error = (await answer.catch((caught) => caught)) as RpcError
    return [error.message, error.reason]
  }
  expect(await failed("Missing API key.")).toEqual(["Internal error\n\nMissing API key.", "Internal error"])
  expect(await failed({ details: " Missing API key. " })).toEqual(["Internal error\n\nMissing API key.", "Internal error"])
  expect(await failed({ code: 7 })).toEqual(["Internal error", "Internal error"])
  expect(await failed({ details: 7 })).toEqual(["Internal error", "Internal error"])
  expect(await failed("  ")).toEqual(["Internal error", "Internal error"])
  expect(await failed("Missing API key.", "Failed: Missing API key.")).toEqual(["Failed: Missing API key.", "Failed: Missing API key."])
})

test("marks each message with the JSON-RPC version only for a peer that needs it", () => {
  const { transport, written } = peer()
  const rpc = new JsonRpc(transport, noHandlers, { versioned: true })
  void rpc.request("initialize", {})
  rpc.notify("session/cancel", { sessionId: "s1" })
  expect(written).toEqual([{ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }, { jsonrpc: "2.0", method: "session/cancel", params: { sessionId: "s1" } }])
})

test("passes on the peer's notifications, and answers its requests, even ones that wait", async () => {
  const { transport, written, say } = peer()
  const notes: [string, unknown][] = []
  const asked: (number | string)[] = []
  let approve: (decision: string) => void = () => {}
  new JsonRpc(
    transport,
    {
      notification: (method, params) => void notes.push([method, params]),
      request: (method, _params, id) => {
        asked.push(id)
        if (method === "approve") return new Promise<string>((resolve) => (approve = resolve)).then((decision) => ({ decision }))
        throw new RpcError("Comet does not handle that.", -32601)
      },
      closed: () => {},
    },
    { versioned: false },
  )
  say({ method: "turn/started", params: { turnId: "t1" } })
  say({ id: "a", method: "approve", params: {} })
  say({ id: "b", method: "unknown" })
  await until(() => written.length === 1)
  expect(notes).toEqual([["turn/started", { turnId: "t1" }]])
  expect(asked).toEqual(["a", "b"])
  expect(written).toEqual([{ id: "b", error: { code: -32601, message: "Comet does not handle that." } }])
  approve("accept")
  await until(() => written.length === 2)
  expect(written[1]).toEqual({ id: "a", result: { decision: "accept" } })
})

test("answers a request whose handler fails without a code with JSON-RPC's internal error", async () => {
  const { transport, written, say } = peer()
  new JsonRpc(
    transport,
    {
      ...noHandlers,
      request: (method) => {
        throw method === "plain" ? new Error("Broke.") : new RpcError("No code.")
      },
    },
    { versioned: false },
  )
  say({ id: 1, method: "plain" })
  say({ id: 2, method: "rpc" })
  await until(() => written.length === 2)
  expect(written).toEqual([
    { id: 1, error: { code: -32603, message: "Broke." } },
    { id: 2, error: { code: -32603, message: "No code." } },
  ])
})

test("hands a line that is not JSON to the caller and reads on", async () => {
  const { transport, say } = peer()
  const stray: string[] = []
  const rpc = new JsonRpc(transport, noHandlers, { versioned: true, stray: (line) => void stray.push(line) })
  const asked = rpc.request("session/new")
  say("Open the following link to authenticate: https://example.com")
  say("  ")
  say({ jsonrpc: "2.0", id: 1, result: { sessionId: "s1" } })
  expect(await asked).toEqual({ sessionId: "s1" })
  expect(stray).toEqual(["Open the following link to authenticate: https://example.com"])
})

test("reads on past a line that is not JSON when no one listens for one, and past an answer to no request", async () => {
  const { transport, say } = peer()
  const closed: string[] = []
  const rpc = new JsonRpc(transport, { ...noHandlers, closed: (error) => void closed.push(error.message) }, { versioned: false })
  const asked = rpc.request("thread/start")
  say("Starting up")
  say({ id: 99, result: {} })
  say({ id: 1, result: { threadId: "t1" } })
  expect(await asked).toEqual({ threadId: "t1" })
  expect(closed).toEqual([])
})

test("a close fails every waiting request, hangs up on the peer, says so once, and sends nothing more", async () => {
  const { transport, written } = peer()
  const closed: string[] = []
  let hungUp = false
  const rpc = new JsonRpc({ ...transport, close: () => ((hungUp = true), transport.close()) }, { ...noHandlers, closed: (error) => void closed.push(error.message) }, { versioned: false })
  const waiting = rpc.request("turn/start").catch((error: Error) => error.message)
  rpc.close()
  expect(await waiting).toBe("The connection was closed.")
  expect(hungUp).toBe(true)
  rpc.notify("turn/interrupt")
  await Bun.sleep(0)
  expect(closed).toEqual(["The connection was closed."])
  expect(written).toEqual([{ id: 1, method: "turn/start" }])
})

test("ends with an error when the peer's lines fail with something that is not one", async () => {
  const closed: unknown[] = []
  const transport = {
    lines: (async function* () {
      throw "stdout broke"
    })(),
    write: () => {},
    close: () => {},
  }
  new JsonRpc(transport, { ...noHandlers, closed: (error) => void closed.push(error) }, { versioned: false })
  await until(() => closed.length === 1)
  expect(closed[0]).toBeInstanceOf(Error)
  expect((closed[0] as Error).message).toBe("stdout broke")
})

test("fails every waiting request once the peer is gone, and says so once", async () => {
  const { transport, hangUp } = peer()
  const closed: string[] = []
  const rpc = new JsonRpc(transport, { ...noHandlers, closed: (error) => void closed.push(error.message) }, { versioned: false })
  const waiting = rpc.request("turn/start").catch((error: Error) => error.message)
  hangUp()
  expect(await waiting).toBe("The agent's process ended.")
  expect(await rpc.request("turn/start").catch((error: Error) => error.message)).toBe("The agent's process ended.")
  expect(closed).toEqual(["The agent's process ended."])
})

test("aborts a request by signal without closing the connection, and ignores a late response", async () => {
  const { transport, written, say } = peer()
  const closed: string[] = []
  const rpc = new JsonRpc(transport, { ...noHandlers, closed: (error) => void closed.push(error.message) }, { versioned: false })

  const pre = new AbortController()
  pre.abort(new Error("already aborted"))
  await expect(rpc.request("turn/start", {}, { signal: pre.signal })).rejects.toThrow("already aborted")
  expect(written).toEqual([])

  const abort = new AbortController()
  const timedOut = rpc.request("turn/start", { threadId: "t1" }, { signal: abort.signal })
  const kept = rpc.request("thread/read", { threadId: "t1" })
  abort.abort(new Error("timed out"))
  await expect(timedOut).rejects.toThrow("timed out")

  say({ id: 1, result: { turn: { id: "late" } } })
  say({ id: 2, result: { thread: { id: "t1" } } })
  expect(await kept).toEqual({ thread: { id: "t1" } })
  expect(closed).toEqual([])
})

test("invokes onLate synchronously before subsequent notifications, isolates throws, and clears on close", async () => {
  const { transport, say } = peer()
  const trace: string[] = []
  const rpc = new JsonRpc(transport, { ...noHandlers, notification: (m) => void trace.push(`notif:${m}`) }, { versioned: false })
  const lateEvents: LateSettlement<unknown>[] = []

  const abortOk = new AbortController()
  const pOk = rpc.request("turn/start", {}, {
    signal: abortOk.signal,
    onLate: (s) => {
      lateEvents.push(s)
      trace.push("late:1")
    },
  })
  abortOk.abort(new Error("timeout-1"))
  await expect(pOk).rejects.toThrow("timeout-1")

  const abortErr = new AbortController()
  const pErr = rpc.request("turn/start", {}, {
    signal: abortErr.signal,
    onLate: (s) => {
      lateEvents.push(s)
      trace.push("late:2")
      throw new Error("sync boom")
    },
  })
  abortErr.abort(new Error("timeout-2"))
  await expect(pErr).rejects.toThrow("timeout-2")

  const abortClose = new AbortController()
  const pClose = rpc.request("turn/start", {}, { signal: abortClose.signal, onLate: (s) => void lateEvents.push(s) })
  abortClose.abort(new Error("timeout-3"))
  await expect(pClose).rejects.toThrow("timeout-3")

  say({ id: 1, result: { turn: { id: "late-1" } } })
  say({ method: "turn/started", params: {} })
  say({ id: 2, error: { code: -32000, message: "Late failure" } })
  await until(() => trace.length === 3)
  expect(trace).toEqual(["late:1", "notif:turn/started", "late:2"])
  expect(lateEvents).toHaveLength(2)
  expect(lateEvents[0]).toEqual({ ok: true, result: { turn: { id: "late-1" } } })
  expect(lateEvents[1]).toMatchObject({ ok: false })
  if (!lateEvents[1]!.ok) expect(lateEvents[1]!.error.message).toBe("Late failure")

  rpc.close()
  say({ id: 3, result: { turn: { id: "late-3" } } })
  await Bun.sleep(10)
  expect(lateEvents).toHaveLength(2)
})
