import { expect, jest, test } from "bun:test"
import { until } from "../../test-support"
import { RpcError } from "../../platform/json-rpc"
import { AcpConnection, START_TIMEOUT_MS, type AcpClient } from "./protocol"
import { fakeAcpAgent } from "./test-agent"

const client: AcpClient = { update: () => {}, permission: async () => ({ outcome: { outcome: "cancelled" } }), closed: () => {} }
const CLIENT_INFO = { name: "fake-client", version: "1.0.0" }

test("initializes without offering Comet's files or terminals, then authenticates", async () => {
  const agent = fakeAcpAgent()
  await AcpConnection.open(agent.process, client, { clientInfo: CLIENT_INFO, authMethod: "fake-auth" })
  expect(agent.written.map((message) => message.method)).toEqual(["initialize", "authenticate"])
  expect(agent.sent("initialize")[0]).toEqual({ protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false, session: { compaction: {} } }, clientInfo: CLIENT_INFO })
  expect(agent.sent("authenticate")[0]).toEqual({ methodId: "fake-auth" })
  expect(agent.written.every((message) => message.jsonrpc === "2.0")).toBe(true)
})

test("offers form questions only to an agent whose client answers them, and passes them on", async () => {
  const agent = fakeAcpAgent()
  const asked: unknown[] = []
  await AcpConnection.open(agent.process, { ...client, elicit: async (request) => (asked.push(request), { action: "decline" }) }, { clientInfo: CLIENT_INFO })
  expect(agent.sent("initialize")[0].clientCapabilities).toEqual({ fs: { readTextFile: false, writeTextFile: false }, terminal: false, session: { compaction: {} }, elicitation: { form: {} } })
  const form = { sessionId: "s1", mode: "form", message: "1 question", requestedSchema: { type: "object", properties: {} } }
  expect(await agent.request("elicitation/create", form)).toEqual({ action: "decline" })
  expect(asked).toEqual([form])
})

test("closes the process when authentication fails", async () => {
  const agent = fakeAcpAgent({ authenticate: () => Promise.reject({ code: -32000, message: "Authentication required" }) })
  const error = await AcpConnection.open(agent.process, client, { clientInfo: CLIENT_INFO, authMethod: "fake-auth" }).catch((caught) => caught)
  expect(error).toBeInstanceOf(RpcError)
  expect(error.code).toBe(-32000)
  await agent.process.exited
})

test("refuses the agent's requests for files Comet does not offer", async () => {
  const agent = fakeAcpAgent()
  await AcpConnection.open(agent.process, client, { clientInfo: CLIENT_INFO })
  expect(agent.written.map((message) => message.method)).toEqual(["initialize"])
  agent.print(JSON.stringify({ jsonrpc: "2.0", id: 9, method: "fs/read_text_file", params: { path: "/etc/hosts" } }))
  await until(() => agent.written.some((message) => message.id === 9))
  expect(agent.written.find((message) => message.id === 9)?.error).toEqual({ code: -32601, message: "Comet does not handle fs/read_text_file." })
})

test("passes on the agent's session updates and permission requests, and nothing else", async () => {
  const agent = fakeAcpAgent()
  const updates: unknown[] = []
  const allow = { outcome: { outcome: "selected", optionId: "once" } } as const
  await AcpConnection.open(agent.process, { ...client, update: (notification) => updates.push(notification), permission: async () => allow }, { clientInfo: CLIENT_INFO })
  agent.print(JSON.stringify({ jsonrpc: "2.0", method: "session/other", params: { sessionId: "s1" } }))
  agent.update({ sessionUpdate: "usage_update", used: 1, size: 10 })
  const answer = await agent.request("session/request_permission", { sessionId: "s1", toolCall: { toolCallId: "t1" }, options: [] })
  expect(answer).toEqual(allow)
  expect(updates).toEqual([{ sessionId: "s1", update: { sessionUpdate: "usage_update", used: 1, size: 10 } }])
})

test("hands the agent's stray lines on stdout and stderr to the client", async () => {
  const agent = fakeAcpAgent()
  const stray: string[] = []
  await AcpConnection.open(agent.process, { ...client, stray: (line) => stray.push(line) }, { clientInfo: CLIENT_INFO })
  agent.print("Loading the model")
  agent.printError("warning: slow disk")
  await until(() => stray.length === 2)
  expect(stray.sort()).toEqual(["Loading the model", "warning: slow disk"])
})

test("sends each session call to the agent and answers what it says", async () => {
  const agent = fakeAcpAgent({ "session/load": () => ({ configOptions: [] }) })
  const connection = await AcpConnection.open(agent.process, client, { clientInfo: CLIENT_INFO })
  const params = { cwd: "/repo", mcpServers: [] }
  expect(await connection.newSession(params)).toMatchObject({ sessionId: "s1" })
  expect(await connection.loadSession("s1", params)).toEqual({ configOptions: [] })
  expect(agent.sent("session/load")).toEqual([{ sessionId: "s1", ...params }])
  const prompting = connection.prompt("s1", [{ type: "text", text: "Hi" }])
  await until(() => agent.sent("session/prompt").length === 1)
  connection.cancel("s1")
  await until(() => agent.sent("session/cancel").length === 1)
  agent.endTurn("cancelled")
  expect(await prompting).toBe("cancelled")
  expect(agent.sent("session/prompt")).toEqual([{ sessionId: "s1", prompt: [{ type: "text", text: "Hi" }] }])
  expect(agent.sent("session/cancel")).toEqual([{ sessionId: "s1" }])
  await connection.setMode("s1", "plan")
  expect(agent.sent("session/set_mode")).toEqual([{ sessionId: "s1", modeId: "plan" }])
  expect((await connection.setConfigOption("s1", "thinking", "low"))?.find((option) => option.id === "thinking")?.currentValue).toBe("low")
  expect(agent.sent("session/set_config_option")).toEqual([{ sessionId: "s1", configId: "thinking", value: "low" }])
  connection.close()
  await agent.process.exited
})

test("answers no settings when the agent sends none back", async () => {
  const agent = fakeAcpAgent({ "session/set_config_option": () => null })
  const connection = await AcpConnection.open(agent.process, client, { clientInfo: CLIENT_INFO })
  expect(await connection.setConfigOption("s1", "model", "claude-sonnet")).toBeUndefined()
})

test("gives up on an agent that does not answer a call that starts a session, and ends its process", async () => {
  const silent = () => new Promise(() => {})
  const resuming = fakeAcpAgent({ "session/resume": silent })
  const connection = await AcpConnection.open(resuming.process, client, { clientInfo: CLIENT_INFO })
  const starting = fakeAcpAgent({ initialize: silent })
  const calls = [
    ["initialize", starting, () => AcpConnection.open(starting.process, client, { clientInfo: CLIENT_INFO })],
    ["session/resume", resuming, () => connection.resumeSession("s1", { cwd: "/repo", mcpServers: [] })],
  ] as const
  for (const [method, agent, call] of calls) {
    jest.useFakeTimers()
    let failure: Error | undefined
    try {
      const waiting = call().catch((error: Error) => (failure = error))
      for (let i = 0; i < 10 && agent.sent(method).length === 0; i++) await Promise.resolve()
      jest.advanceTimersByTime(START_TIMEOUT_MS - 1)
      await Promise.resolve()
      expect(failure).toBeUndefined()
      jest.advanceTimersByTime(1)
      await waiting
    } finally {
      jest.useRealTimers()
    }
    expect(agent.sent(method).length).toBe(1)
    expect(failure?.message).toBe(`The agent did not answer ${method} in 90 seconds, so Comet stopped it.`)
    await agent.process.exited
  }
})

test("times out hung authenticate, session/set_mode, and session/set_config_option unless interactiveAuth is true", async () => {
  const silent = () => new Promise(() => {})
  const hungAuth = fakeAcpAgent({ authenticate: silent })
  const hungMode = fakeAcpAgent({ "session/set_mode": silent })
  const modeConn = await AcpConnection.open(hungMode.process, client, { clientInfo: CLIENT_INFO })
  const hungOpt = fakeAcpAgent({ "session/set_config_option": silent })
  const optConn = await AcpConnection.open(hungOpt.process, client, { clientInfo: CLIENT_INFO })

  for (const [method, agent, call] of [
    ["authenticate", hungAuth, () => AcpConnection.open(hungAuth.process, client, { clientInfo: CLIENT_INFO, authMethod: "oauth" })],
    ["session/set_mode", hungMode, () => modeConn.setMode("s1", "plan")],
    ["session/set_config_option", hungOpt, () => optConn.setConfigOption("s1", "model", "flash")],
  ] as const) {
    jest.useFakeTimers()
    let failure: Error | undefined
    try {
      const waiting = call().catch((error: Error) => (failure = error))
      for (let i = 0; i < 10 && agent.sent(method).length === 0; i++) await Promise.resolve()
      jest.advanceTimersByTime(START_TIMEOUT_MS - 1)
      await Promise.resolve()
      expect(failure).toBeUndefined()
      jest.advanceTimersByTime(1)
      await waiting
    } finally {
      jest.useRealTimers()
    }
    expect(agent.sent(method).length).toBe(1)
    expect(failure?.message).toBe(`The agent did not answer ${method} in 90 seconds, so Comet stopped it.`)
    await agent.process.exited
  }

  let finishAuth!: () => void
  const interactive = fakeAcpAgent({ authenticate: () => new Promise<void>((resolve) => (finishAuth = resolve)) })
  jest.useFakeTimers()
  let settled = false
  try {
    const opening = AcpConnection.open(interactive.process, client, { clientInfo: CLIENT_INFO, authMethod: "oauth", interactiveAuth: true }).then((c) => { settled = true; return c })
    for (let i = 0; i < 10 && interactive.sent("authenticate").length === 0; i++) await Promise.resolve()
    jest.advanceTimersByTime(START_TIMEOUT_MS + 60_000)
    await Promise.resolve()
    expect(settled).toBe(false)
    finishAuth()
    const conn = await opening
    conn.close()
  } finally {
    jest.useRealTimers()
  }
  await interactive.process.exited
})
