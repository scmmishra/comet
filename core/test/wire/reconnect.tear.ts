import { assert, choice, expect, host, test, type Choice } from "@anomaly/tear/mbt"
import type { FollowUp, TabInfo, ThreadItem } from "@comet/protocol"
import { ReferenceWireClient } from "./client"
import { startWireWorld, type WireTestWorld } from "./harness"

const TABS = ["t1", "t2"] as const
type Tab = (typeof TABS)[number]
const SLOTS = [0, 1] as const
type Slot = (typeof SLOTS)[number]
const DIRECTIVES = ["[slow]", "[ask-permission]", "[fail]"] as const
// The core sends nothing for this long only once it has caught up with every client.
const QUIET_MS = 250

type Act =
  // A send with no text sends the next numbered message, which the check follows.
  | { op: "send"; slot: Slot; tab: Tab; text?: string; followUp: FollowUp }
  | { op: "answer"; slot: Slot; tab: Tab; requestId: string }
  | { op: "interrupt"; slot: Slot; tab: Tab }
  | { op: "switch"; slot: Slot; tab: Tab }
  | { op: "connect"; slot: Slot }
  | { op: "disconnect"; slot: Slot }
  | { op: "restart" }

type Permission = Extract<ThreadItem, { type: "permission" }>

interface Snapshot { items: ThreadItem[]; rows: unknown[]; busy: boolean; queue: string[] }

// A client loads the tab at the front when it connects, and each tab it brings to the front after.
const opened = new WeakMap<ReferenceWireClient, Set<Tab>>()
const hydrated = (client: ReferenceWireClient, tab: Tab) => !!opened.get(client)?.has(tab)
const snapshot = (client: ReferenceWireClient, tab: Tab): Snapshot => {
  const view = client.tab(tab)
  // The core keeps no answered permission or question, so only a client that saw the turn holds one.
  const items = view.items.filter((i) => !((i.type === "permission" || i.type === "question") && i.answered))
  return { items, rows: view.rows, busy: view.busy, queue: view.queue.map((m) => m.text) }
}
const openPermission = (items: readonly ThreadItem[]) => items.find((i): i is Permission => i.type === "permission" && !i.answered)

class System {
  readonly clients: (ReferenceWireClient | undefined)[] = [undefined, undefined]
  fresh?: { active?: string; tabs: Partial<Record<Tab, Snapshot>> }
  private numbered = 0

  private constructor(readonly world: WireTestWorld) {}

  static async boot() {
    const world = await startWireWorld()
    const system = new System(world)
    const tab = (id: Tab): TabInfo => ({ id, title: "New session", project: world.repoDir, terminals: [], agent: "codex", model: "default", permissionMode: "default" })
    const first = await system.connect(0)
    first.send({ type: "tabs.save", tabs: [tab("t1"), tab("t2")], active: "t1" })
    await first.waitFor(() => first.recent.includes(world.repoDir), 8000, "tabs saved")
    first.tabs = [tab("t1"), tab("t2")]
    first.activeTabId = "t1"
    opened.get(first)!.add("t1")
    return system
  }

  async connect(slot: Slot) {
    const client = await this.world.connect()
    await client.waitFor(() => client.settings !== undefined, 8000, "greet")
    opened.set(client, new Set(client.activeTabId ? [client.activeTabId as Tab] : []))
    this.clients[slot] = client
    return client
  }

  // Answers with the numbered message it sent, as `tab:text`.
  async perform(a: Act): Promise<string | null> {
    if (a.op === "restart") {
      await this.world.restart()
      this.clients.fill(undefined)
      return null
    }
    if (a.op === "connect") {
      await this.connect(a.slot)
      return null
    }
    const client = this.clients[a.slot]
    if (!client || client.closed) return null
    switch (a.op) {
      case "disconnect":
        client.close()
        await client.waitFor(() => client.closed, 5000, "closed")
        this.clients[a.slot] = undefined
        return null
      case "send": {
        const text = a.text ?? `m${++this.numbered}`
        client.send({ type: "session.send", tabId: a.tab, text, followUp: a.followUp })
        return a.text ? null : `${a.tab}:${text}`
      }
      case "answer":
        client.send({ type: "permission.answer", tabId: a.tab, requestId: a.requestId, answer: "allow" })
        return null
      case "interrupt":
        client.send({ type: "session.interrupt", tabId: a.tab })
        return null
      case "switch":
        // The core does not echo a save to the client that sent it, so the client keeps its own tabs.
        opened.get(client)!.add(a.tab)
        client.activeTabId = a.tab
        client.send({ type: "tabs.save", tabs: client.tabs, active: a.tab })
        return null
    }
  }

  live() {
    return this.clients.flatMap((client, slot) => (client && !client.closed ? [{ client, slot: slot as Slot }] : []))
  }

  async quiet() {
    let seen = -1
    while (true) {
      const now = this.live().reduce((sum, { client }) => sum + client.received.length, 0)
      if (now === seen) return
      seen = now
      await Bun.sleep(QUIET_MS)
    }
  }

  // A client that connects now sees what the core holds, for the tab at the front.
  async takeFresh() {
    await this.quiet()
    const client = await this.world.connect()
    await client.waitFor(() => client.settings !== undefined, 8000, "fresh greet")
    const active = client.activeTabId as Tab | undefined
    await Bun.sleep(QUIET_MS)
    this.fresh = { active, tabs: active ? { [active]: snapshot(client, active) } : {} }
    client.close()
    await client.waitFor(() => client.closed, 5000, "fresh closed")
  }
}

const systemHost = host<System, Act, string | null, unknown>({
  open: () => System.boot(),
  act: (system, a) => system.perform(a),
  // Two clients send in the same tick. A connect or disconnect ends before the next action, since it swaps a client.
  // A restart goes last, once the core has read what the round sent: a message the core never read is not a lost one.
  async round(system, actions) {
    const replies = new Map<Act, string | null>()
    for (const a of actions) if (a.op !== "restart") replies.set(a, await system.perform(a))
    for (const a of actions) if (a.op === "restart") { await system.quiet(); replies.set(a, await system.perform(a)) }
    return actions.map((a) => replies.get(a) ?? null)
  },
  settle: (system) => system.takeFresh(),
  observe: (system) => ({
    active: system.fresh?.active ?? null,
    clients: system.live().map(({ slot, client }) => ({ slot, tabs: Object.fromEntries(TABS.filter((t) => hydrated(client, t)).map((t) => [t, client.tab(t).items.length])) })),
  }),
  close: (system) => system.world.stop(),
})

export default test<Act, { sent: string[] }, { system: typeof systemHost }>({
  id: "wire-reconnect",
  description: "Clients that drop, reconnect and outlive a core restart see what a new client sees",
  maxSteps: 12,
  concurrency: 2,
  hosts: { system: systemHost },
  state: () => ({ sent: [] }),
  choices(w): Choice<Act>[] {
    const system = w.apps.system
    const out: Choice<Act>[] = [choice<Act>({ op: "restart" }, 1)]
    for (const slot of SLOTS) {
      const client = system.clients[slot]
      if (!client || client.closed) {
        out.push(choice<Act>({ op: "connect", slot }, 3))
        continue
      }
      out.push(choice<Act>({ op: "disconnect", slot }, 2))
      for (const tab of TABS) {
        out.push(choice<Act>({ op: "switch", slot, tab }, 1))
        if (!hydrated(client, tab)) continue
        for (const followUp of ["steer", "queue"] as const) out.push(choice<Act>({ op: "send", slot, tab, followUp }, 3))
        for (const directive of DIRECTIVES) out.push(choice<Act>({ op: "send", slot, tab, text: directive, followUp: "steer" }, 1))
        const asked = openPermission(client.tab(tab).items)
        if (asked) out.push(choice<Act>({ op: "answer", slot, tab, requestId: asked.requestId }, 3))
        if (client.tab(tab).busy) out.push(choice<Act>({ op: "interrupt", slot, tab }, 2))
      }
    }
    return out
  },
  act(w, a) {
    w.hosts.system.send(a)
  },
  reply(w, _sent, reply) {
    if (reply) w.state.sent.push(reply as string)
  },
  check(w) {
    const system = w.apps.system
    const fresh = system.fresh
    if (!fresh) return
    for (const { client, slot } of system.live()) {
      expect(client.errors.map((e) => e.message), `client-${slot}-no-errors`).toEqual([])
      expect(client.activeTabId, `client-${slot}-active-matches-fresh`).toEqual(fresh.active)
      for (const tab of TABS) {
        if (!hydrated(client, tab)) continue
        const ids = client.tab(tab).items.map((i) => i.id)
        assert(new Set(ids).size === ids.length, "unique-item-ids", `client ${slot} has duplicate items in ${tab}`)
        const seen = fresh.tabs[tab]
        if (seen) expect(snapshot(client, tab), `client-${slot}-matches-fresh`).toEqual(seen)
      }
    }
    // Every plain message sent to the front tab shows once, as a message or in the queue.
    const tab = fresh.active as Tab | undefined
    const seen = tab && fresh.tabs[tab]
    if (!tab || !seen) return
    const shown = [...seen.items.flatMap((i) => (i.type === "user" ? [i.text] : [])), ...seen.queue]
    for (const sent of w.state.sent) {
      const [at, text] = sent.split(":") as [Tab, string]
      if (at !== tab) continue
      const count = shown.filter((s) => s === text).length
      assert(count === 1, "message-shows-once", `${tab}: "${text}" shows ${count} times`)
    }
  },
})
