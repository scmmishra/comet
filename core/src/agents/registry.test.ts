import { expect, test, spyOn } from "bun:test"
import type { AgentInfo, CoreMessage } from "@comet/protocol"
import { fakeAgent, until } from "../test-support"
import { requireFeature, type AgentMcp } from "./agent"
import { Agents } from "./registry"

const settings = { compactIdle: () => false }
/** The agents of the last `agents` message sent. */
const last = (sent: CoreMessage[]) => (sent.findLast((message) => message.type === "agents") as Extract<CoreMessage, { type: "agents" }>).agents
const row = (agents: readonly AgentInfo[], id: string) => agents.find((agent) => agent.id === id)!

test("sends every agent as unread, reads each once on the first ask, and sends the list again as each reports", async () => {
  const sent: CoreMessage[] = []
  const agents = new Agents((message) => sent.push(message), settings, { claude: fakeAgent("claude").make, codex: fakeAgent("codex", ["steer"]).make })
  const replies: CoreMessage[] = []
  agents.send((message) => replies.push(message))
  expect(last(replies).map((agent) => [agent.id, agent.state, agent.features])).toEqual([
    ["claude", "checking", []],
    ["codex", "checking", ["steer"]],
  ])
  await Bun.sleep(0)
  expect(last(sent).map((agent) => [agent.id, agent.state, agent.models.length])).toEqual([
    ["claude", "ready", 1],
    ["codex", "ready", 1],
  ])
  const before = sent.length
  agents.send(() => {})
  await Bun.sleep(0)
  expect(sent.length).toBe(before)
})

test("keeps what an agent reported when it reports something else", async () => {
  const sent: CoreMessage[] = []
  const agents = new Agents((message) => sent.push(message), settings, { codex: fakeAgent("codex").make })
  agents.send(() => {})
  await Bun.sleep(0)
  agents.refreshUsage()
  await Bun.sleep(0)
  expect(row(last(sent), "codex")).toMatchObject({ state: "ready", usage: { windows: [{ percent: 10 }] } })
  expect(agents.info("codex")?.models).toHaveLength(1)
})

test("an agent that cannot be read says why in its own row, and the others still show", async () => {
  const sent: CoreMessage[] = []
  const broken = fakeAgent("codex")
  const agents = new Agents((message) => sent.push(message), settings, {
    claude: fakeAgent("claude").make,
    codex: (host) => ({ ...broken.make(host), inspect: () => Promise.reject(new Error("codex exited with code 1")) }),
  })
  agents.send(() => {})
  await Bun.sleep(0)
  expect(row(last(sent), "codex")).toMatchObject({ state: "signed-out", problem: "codex exited with code 1" })
  expect(row(last(sent), "claude").state).toBe("ready")
})

test("stops a sign-in the user cancels, reports no error, and reads the agent again", async () => {
  const sent: CoreMessage[] = []
  const codex = fakeAgent("codex", ["sign-in"])
  let started = false
  const agents = new Agents((message) => sent.push(message), settings, {
    codex: (host) => ({
      ...codex.make(host),
      signIn: (signal) => {
        started = true
        host.publish({ signInLink: "https://auth.openai.com/x" })
        return new Promise((_, reject) => signal.addEventListener("abort", () => reject(new Error("Cancelled."))))
      },
    }),
  })
  const signingIn = agents.run("codex", "signIn")
  await until(() => started)
  expect(row(last(sent), "codex")).toMatchObject({ state: "signing-in", signInLink: "https://auth.openai.com/x" })
  // A second ask while one runs does nothing.
  await agents.run("codex", "signIn")
  agents.cancel("codex")
  await signingIn
  expect(row(last(sent), "codex").state).toBe("ready")
  expect(row(last(sent), "codex").signInLink).toBeUndefined()
})

test("a cancel stops an install, and leaves an update running, so an update that then fails still reports its error", async () => {
  const sent: CoreMessage[] = []
  const claude = fakeAgent("claude")
  let fail = (_error: Error) => {}
  let stopped = false
  const agents = new Agents((message) => sent.push(message), settings, {
    claude: (host) => ({
      ...claude.make(host),
      update: () => new Promise<void>((_, reject) => (fail = reject)),
      install: (signal) =>
        new Promise<void>((_, reject) =>
          signal.addEventListener("abort", () => {
            stopped = true
            reject(new Error("Cancelled."))
          }),
        ),
    }),
  })
  const installing = agents.run("claude", "install")
  agents.cancel("claude")
  await installing
  expect(stopped).toBe(true)
  expect(row(last(sent), "claude").state).toBe("ready")

  const updating = agents.run("claude", "update")
  agents.cancel("claude")
  await Bun.sleep(0)
  expect(row(last(sent), "claude").state).toBe("updating")
  fail(new Error("npm failed"))
  await expect(updating).rejects.toThrow("npm failed")
})

test("reads each agent's slash commands, and none from an agent that has none", async () => {
  const claude = fakeAgent("claude")
  const skill = { name: "pdf", description: "Reads a PDF", ownProject: false, group: "User" }
  const agents = new Agents(() => {}, settings, { claude: (host) => ({ ...claude.make(host), commands: async () => [skill] }), codex: fakeAgent("codex").make })
  expect(await agents.commands("/work/app")).toEqual({ claude: [skill], codex: [] })
})

test("reads a folder's commands once at a time, and not again for 30 seconds unless the read failed", async () => {
  const reads: { dir: string; answer: PromiseWithResolvers<[] | null> }[] = []
  const claude = fakeAgent("claude")
  const commands = (dir: string) => {
    const answer = Promise.withResolvers<[] | null>()
    reads.push({ dir, answer })
    return answer.promise
  }
  const agents = new Agents(() => {}, settings, { claude: (host) => ({ ...claude.make(host), commands }), codex: fakeAgent("codex").make })
  const ask = (dir = "/work/app") => agents.commands(dir)
  const both = [ask(), ask()]
  expect(reads).toHaveLength(1)
  reads[0]!.answer.resolve(null)
  expect(await Promise.all(both)).toEqual([{ claude: null, codex: [] }, { claude: null, codex: [] }])
  const broken = ask()
  reads[1]!.answer.reject(new Error("Broken"))
  await expect(broken).rejects.toThrow("Broken")
  const read = ask()
  const other = ask("/work/api")
  expect(reads.map(({ dir }) => dir)).toEqual(["/work/app", "/work/app", "/work/app", "/work/api"])
  reads[2]!.answer.resolve([])
  reads[3]!.answer.resolve([])
  expect(await read).toEqual({ claude: [], codex: [] })
  await other
  const now = Date.now()
  const clock = spyOn(Date, "now").mockImplementation(() => now + 29_000)
  try {
    await ask()
    expect(reads).toHaveLength(4)
    clock.mockImplementation(() => now + 31_000)
    void ask()
    expect(reads).toHaveLength(5)
  } finally {
    clock.mockRestore()
  }
})

test("gives an agent's MCP reader, and refuses an agent without one", () => {
  const claude = fakeAgent("claude", ["mcp"])
  const reader: AgentMcp = { read: async () => {}, toggle: async () => {} }
  const agents = new Agents(() => {}, settings, {
    claude: (host) => ({ ...claude.make(host), mcp: reader }),
    codex: fakeAgent("codex", ["mcp"]).make,
    antigravity: fakeAgent("antigravity").make,
  })
  expect(agents.mcp("claude")).toBe(reader)
  expect(() => agents.mcp("codex")).toThrow("Fake codex lists the mcp feature but has no MCP reader.")
  expect(() => agents.mcp("antigravity")).toThrow("Fake antigravity cannot list its MCP servers.")
})

test("closes every agent", () => {
  const claude = fakeAgent("claude")
  const codex = fakeAgent("codex")
  new Agents(() => {}, settings, { claude: claude.make, codex: codex.make }).close()
  expect([claude.calls, codex.calls]).toEqual([["closed"], ["closed"]])
})

test("runs what an agent can do to itself, reads it again, and refuses what it cannot do", async () => {
  const codex = fakeAgent("codex", ["sign-in"])
  const sent: CoreMessage[] = []
  const agents = new Agents((message) => sent.push(message), settings, { codex: codex.make })
  await agents.run("codex", "signIn")
  expect(codex.calls).toEqual(["signIn"])
  const states = sent.flatMap((message) => (message.type === "agents" ? [row(message.agents, "codex").state] : []))
  expect(states).toEqual(["signing-in", "ready"])
  await expect(agents.run("codex", "update")).rejects.toThrow("Fake codex has no updater Comet can run.")
  expect(() => agents.get("antigravity")).toThrow("Comet does not run an agent called antigravity.")
  expect(() => requireFeature(agents.get("codex"), "fork", "fork a thread")).toThrow("Fake codex cannot fork a thread.")
})
