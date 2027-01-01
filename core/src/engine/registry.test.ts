import { afterEach, expect, test } from "bun:test"
import type { AgentId, AgentInfo, AgentPatch, CoreMessage } from "@comet/protocol"
import { fakeAgent, until } from "../test-support"
import { requireFeature, type Driver, type DriverHost } from "./driver"
import { Agents, type AgentSettings } from "./registry"
import { LoopStore } from "./store"

const settings = { coreVersion: "0.0.0", compactIdle: () => false }

const stores: LoopStore[] = []

afterEach(() => {
  for (const store of stores.splice(0)) store.close()
})

function openStore() {
  const store = new LoopStore(":memory:")
  stores.push(store)
  return store
}

function applyPatch(agent: AgentInfo, patch: AgentPatch): AgentInfo {
  const next: Record<string, unknown> = { ...agent }
  for (const [key, value] of Object.entries(patch)) {
    if (key === "id") continue
    if (value === null) delete next[key]
    else if (value !== undefined) next[key] = value
  }
  return next as unknown as AgentInfo
}

function openRegistry(makers?: Partial<Record<AgentId, (host: DriverHost) => Driver>>, options?: { readonly inspect?: boolean }) {
  const sent: CoreMessage[] = []
  let view: AgentInfo[] = []
  const take = (message: CoreMessage) => {
    sent.push(message)
    if (message.type === "agents") view = [...message.agents]
    else if (message.type === "agent.patch") view = view.map((a) => (a.id === message.id ? applyPatch(a, message) : a))
  }
  const agents = new Agents(take, settings, makers, { store: openStore() })
  if (options?.inspect !== false) agents.send(take)
  return { agents, sent, view: () => view, row: (id: AgentId) => view.find((a) => a.id === id)! }
}

const row = (agents: readonly AgentInfo[], id: string) => agents.find((agent) => agent.id === id)!

test("sends every agent as unread, reads each once on the first ask, and broadcasts incremental patches as each reports", async () => {
  const { agents, sent, view } = openRegistry({ claude: fakeAgent("claude").make, codex: fakeAgent("codex", ["steer"]).make }, { inspect: false })
  const replies: CoreMessage[] = []
  agents.send((message) => {
    replies.push(message)
    if (message.type === "agents") {
      expect(message.agents.map((agent) => [agent.id, agent.state, agent.features])).toEqual([
        ["claude", "checking", []],
        ["codex", "checking", ["steer"]],
      ])
    }
  })
  expect(replies).toHaveLength(1)
  const initial = (replies[0] as Extract<CoreMessage, { type: "agents" }>).agents
  await Bun.sleep(0)
  const patched = sent.reduce(
    (acc, message) => (message.type === "agent.patch" ? acc.map((a) => (a.id === message.id ? applyPatch(a, message) : a)) : acc),
    [...initial],
  )
  expect(patched.map((agent) => [agent.id, agent.state, agent.models.length])).toEqual([
    ["claude", "ready", 1],
    ["codex", "ready", 1],
  ])
  expect(sent.every((m) => m.type === "agent.patch")).toBe(true)
  expect(view()).toEqual([])
  const before = sent.length
  agents.send(() => {})
  await Bun.sleep(0)
  expect(sent.length).toBe(before)
})

test("keeps what an agent reported when it reports something else", async () => {
  const { agents, row: findRow } = openRegistry({ codex: fakeAgent("codex").make })
  await Bun.sleep(0)
  agents.refreshUsage()
  await Bun.sleep(0)
  expect(findRow("codex")).toMatchObject({ state: "ready", usage: { windows: [{ percent: 10 }] } })
  expect(agents.info("codex")?.models).toHaveLength(1)
})

test("an agent that cannot be read says why in its own row, and the others still show", async () => {
  const broken = fakeAgent("codex")
  const { row: findRow } = openRegistry({
    claude: fakeAgent("claude").make,
    codex: (host) => ({ ...broken.make(host), inspect: () => Promise.reject(new Error("codex exited with code 1")) }),
  })
  await Bun.sleep(0)
  expect(findRow("codex")).toMatchObject({ state: "signed-out", problem: "codex exited with code 1" })
  expect(findRow("claude").state).toBe("ready")
})

test("stops a sign-in the user cancels, reports no error, and reads the agent again", async () => {
  const codex = fakeAgent("codex", ["sign-in"])
  let started = false
  const { agents, row: findRow, sent } = openRegistry({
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
  expect(findRow("codex")).toMatchObject({ state: "signing-in", signInLink: "https://auth.openai.com/x" })
  await agents.run("codex", "signIn")
  agents.cancel("codex")
  await signingIn
  expect(findRow("codex").state).toBe("ready")
  expect(findRow("codex").signInLink).toBeUndefined()
  expect(sent.some((m) => m.type === "agent.patch" && m.id === "codex" && m.signInLink === null)).toBe(true)
})

test("a cancel stops an install, and leaves an update running, so an update that then fails still reports its error", async () => {
  const claude = fakeAgent("claude")
  let fail = (_error: Error) => {}
  let stopped = false
  const { agents, row: findRow } = openRegistry({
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
  expect(findRow("claude").state).toBe("ready")

  const updating = agents.run("claude", "update")
  agents.cancel("claude")
  await Bun.sleep(0)
  expect(findRow("claude").state).toBe("updating")
  fail(new Error("npm failed"))
  await expect(updating).rejects.toThrow("npm failed")
})

test("gives every driver the core's version", () => {
  const versions: string[] = [], seen = (id: AgentId) => (host: DriverHost) => { versions.push(host.coreVersion); return fakeAgent(id).make(host) }
  new Agents(() => {}, { ...settings, coreVersion: "1.2.3" }, { claude: seen("claude"), codex: seen("codex") }, { store: openStore() }).close()
  expect(versions).toEqual(["1.2.3", "1.2.3"])
})

test("closes every agent", () => {
  const claude = fakeAgent("claude")
  const codex = fakeAgent("codex")
  new Agents(() => {}, settings, { claude: claude.make, codex: codex.make }, { store: openStore() }).close()
  expect([claude.calls, codex.calls]).toEqual([["closed"], ["closed"]])
})

test("runs what an agent can do to itself, reads it again, and refuses what it cannot do", async () => {
  const codex = fakeAgent("codex", ["sign-in"])
  const { agents, sent } = openRegistry({ codex: codex.make }, { inspect: false })
  await agents.run("codex", "signIn")
  expect(codex.calls).toEqual(["signIn"])
  const states = sent.flatMap((message) => (message.type === "agent.patch" && message.id === "codex" && message.state ? [message.state] : []))
  expect(states).toEqual(["signing-in", "ready"])
  await expect(agents.run("codex", "update")).rejects.toThrow("Fake codex has no updater Comet can run.")
  expect(() => agents.get("antigravity")).toThrow("Comet does not run an agent called antigravity.")
  expect(() => requireFeature(agents.get("codex"), "fork", "fork a thread")).toThrow("Fake codex cannot fork a thread.")
  expect(row(agents.info("codex") ? [agents.info("codex")!] : [], "codex").state).toBe("ready")
})

test("close aborts active actions and prevents post-close inspect, run, send, and refreshUsage", async () => {
  const codex = fakeAgent("codex", ["sign-in"])
  let aborted = false
  let inspectCalls = 0
  let usageCalls = 0
  const { agents, sent } = openRegistry({
    codex: (host) => ({
      ...codex.make(host),
      inspect: async () => { inspectCalls++; host.publish({ state: "ready" }) },
      refreshUsage: async () => { usageCalls++ },
      signIn: (signal) => new Promise((_, reject) => signal.addEventListener("abort", () => { aborted = true; reject(new Error("aborted")) })),
    }),
  }, { inspect: false })
  const running = agents.run("codex", "signIn")
  await Bun.sleep(0)
  agents.close()
  await running
  expect(aborted).toBe(true)
  expect(inspectCalls).toBe(0)
  const sentCount = sent.length
  agents.send(() => {})
  agents.refreshUsage()
  await agents.run("codex", "signIn")
  await Bun.sleep(0)
  expect(inspectCalls).toBe(0)
  expect(usageCalls).toBe(0)
  expect(sent).toHaveLength(sentCount)
})

test("re-inspects signed-out agents on refreshUsage at signedOutInspectMs, skipping missing and in-flight actions", async () => {
  let signedOutInspects = 0, signedOutUsage = 0, signedIn = false
  let missingInspects = 0, missingUsage = 0
  let actionInspects = 0
  let finishAction!: () => void
  const store = openStore()
  const sent: CoreMessage[] = []
  const agents = new Agents(
    (m) => sent.push(m),
    settings,
    {
      claude: (host) => ({
        ...fakeAgent("claude").make(host),
        inspect: async () => {
          signedOutInspects++
          host.publish({ state: signedIn ? "ready" : "signed-out" })
        },
        refreshUsage: async () => { signedOutUsage++ },
      }),
      codex: (host) => ({
        ...fakeAgent("codex").make(host),
        inspect: async () => { missingInspects++; host.publish({ state: "missing" }) },
        refreshUsage: async () => { missingUsage++ },
      }),
      antigravity: (host) => ({
        ...fakeAgent("antigravity", ["sign-in"]).make(host),
        inspect: async () => { actionInspects++; host.publish({ state: "signed-out" }) },
        refreshUsage: async () => {},
        signIn: () => new Promise<void>((resolve) => { finishAction = resolve }),
      }),
    },
    { store, signedOutInspectMs: 30 },
  )
  agents.send(() => {})
  await Bun.sleep(0)
  expect([signedOutInspects, missingInspects, actionInspects]).toEqual([1, 1, 1])

  // Start an action on antigravity so it stays busy; wait for cooldown.
  const signingIn = agents.run("antigravity", "signIn")
  agents.refreshUsage()
  await Bun.sleep(0)
  expect([signedOutInspects, signedOutUsage, missingInspects, missingUsage]).toEqual([1, 0, 1, 1])

  // Flip claude to signed in and let cooldown elapse.
  signedIn = true
  await Bun.sleep(40)
  agents.refreshUsage()
  await until(() => agents.info("claude")?.state === "ready" && signedOutUsage === 1)
  expect(signedOutInspects).toBe(2)
  expect(missingInspects).toBe(1)
  expect(actionInspects).toBe(1)

  finishAction()
  await signingIn
  agents.close()
})

test("background inspect finishing during or after an action does not overwrite signing-in or ready", async () => {
  // Subcase A: stale inspect finishes while signIn is still active.
  let inspectCount = 0
  let staleGate = Promise.withResolvers<void>()
  let finishAction!: () => void
  let postActionReady = false
  let view: AgentInfo[] = []
  const store = openStore()
  const take = (message: CoreMessage) => {
    if (message.type === "agents") view = [...message.agents]
    else if (message.type === "agent.patch") view = view.map((a) => (a.id === message.id ? applyPatch(a, message) : a))
  }
  const agents = new Agents(
    take,
    settings,
    {
      codex: (host) => ({
        ...fakeAgent("codex", ["sign-in"]).make(host),
        inspect: async () => {
          const n = ++inspectCount
          if (n === 1) { host.publish({ state: "signed-out" }); return }
          if (n === 2) {
            await staleGate.promise
            host.publish({ state: "signed-out", problem: "stale" })
            return
          }
          host.publish({ state: postActionReady ? "ready" : "signed-out", problem: undefined })
        },
        signIn: () => new Promise<void>((resolve) => {
          host.publish({ signInLink: "https://auth.openai.com/live" })
          finishAction = resolve
        }),
      }),
    },
    { store, signedOutInspectMs: 10 },
  )
  agents.send(take)
  await until(() => agents.info("codex")?.state === "signed-out")
  await Bun.sleep(20)

  agents.refreshUsage()
  await until(() => inspectCount === 2)
  const signingIn = agents.run("codex", "signIn")
  await until(() => agents.info("codex")?.signInLink === "https://auth.openai.com/live")

  staleGate.resolve()
  await Bun.sleep(10)
  expect(view.find((a) => a.id === "codex")).toMatchObject({ state: "signing-in", signInLink: "https://auth.openai.com/live" })
  expect(view.find((a) => a.id === "codex")?.problem).toBeUndefined()

  postActionReady = true
  finishAction()
  await signingIn
  expect(view.find((a) => a.id === "codex")?.state).toBe("ready")

  // Subcase B: signIn finishes while stale inspect is still in flight.
  postActionReady = false
  let bInspectCount = 0
  const bGate = Promise.withResolvers<void>()
  let bFinishAction!: () => void
  const agentsB = new Agents(
    take,
    settings,
    {
      codex: (host) => ({
        ...fakeAgent("codex", ["sign-in"]).make(host),
        inspect: async () => {
          const n = ++bInspectCount
          if (n === 1) { host.publish({ state: "signed-out" }); return }
          if (n === 2) {
            await bGate.promise
            host.publish({ state: "signed-out", problem: "late-stale" })
            return
          }
          host.publish({ state: "ready", problem: undefined })
        },
        signIn: () => new Promise<void>((resolve) => { bFinishAction = resolve }),
      }),
    },
    { store, signedOutInspectMs: 10 },
  )
  agentsB.send(take)
  await until(() => agentsB.info("codex")?.state === "signed-out")
  await Bun.sleep(20)

  agentsB.refreshUsage()
  await until(() => bInspectCount === 2)
  const signingInB = agentsB.run("codex", "signIn")
  bFinishAction()
  await Bun.sleep(10)
  expect(agentsB.info("codex")?.state).toBe("signing-in")

  bGate.resolve()
  await signingInB
  expect(agentsB.info("codex")?.state).toBe("ready")
  expect(agentsB.info("codex")?.problem).toBeUndefined()

  agents.close()
  agentsB.close()
})
