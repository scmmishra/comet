import { afterEach, expect, test } from "bun:test"
import { encodePtyOutput, type ClientMessage, type TabInfo, type ThreadItem } from "@comet/protocol"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DesktopClients } from "../../src/desktop/clients"
import { openDesktop, type Desktop } from "../../src/desktop"
import { threadRows } from "../../src/desktop/thread-rows"
import { Agents } from "../../src/engine/registry"
import { Terminals } from "../../src/engine/terminal/terminals"
import { LoopStore, loopDbPath } from "../../src/engine/store"
import { Delegations } from "../../src/delegate/delegations"
import { dispatch } from "../../src/platform/handlers"
import { ToolSessions } from "../../src/engine/mcp/sessions"
import { createRng } from "./prng"
import { createInvariantAgent, ShadowDesktopClient, stripTransient, type LiveFakeSession } from "./desktop-fakes"

const tempRoots: string[] = []
afterEach(() => {
  for (const dir of tempRoots.splice(0)) rmSync(dir, { recursive: true, force: true })
  delete process.env.COMET_HOME
})

test("Desktop + Engine + LoopStore + DesktopClients uphold all state invariants across 35 randomized seeds", async () => {
  const sharedCounter = { session: 0, msg: 0 }
  const codexDriver = createInvariantAgent("codex", false, sharedCounter)
  const agyDriver = createInvariantAgent("antigravity", true, sharedCounter)

  for (let seed = 1; seed <= 35; seed++) {
    const rng = createRng(seed)
    const home = mkdtempSync(join(tmpdir(), "comet-inv-"))
    const proj = mkdtempSync(join(tmpdir(), "comet-inv-proj-"))
    tempRoots.push(home, proj)
    process.env.COMET_HOME = home

    let store!: LoopStore
    let agents!: Agents
    let clients!: DesktopClients
    let desktop!: Desktop
    let liveClient!: ShadowDesktopClient

    const boot = async (tabs?: TabInfo[], active?: string) => {
      store = new LoopStore(loopDbPath())
      clients = new DesktopClients()
      agents = new Agents(
        clients.broadcast,
        { compactIdle: () => false },
        { codex: codexDriver.make, antigravity: agyDriver.make },
        { store },
      )
      desktop = openDesktop({
        broadcast: clients.broadcast,
        terminals: new Terminals({ output: (id, data) => clients.broadcastBinary(encodePtyOutput(id, data)), exit: (id, ended) => clients.broadcast({ type: "terminal.exit", id, ...ended }) }),
        agents,
        loopStore: store,
        delegations: new Delegations(agents),
        tools: new ToolSessions(() => "http://127.0.0.1:0/mcp"),
        tabClosed: (id) => clients.forget(id),
        worktreeGoing: () => {},
        tabsChanged: () => {},
        stale: () => {},
        turnEnded: () => {},
        threadShown: () => {},
      })
      liveClient = new ShadowDesktopClient(clients)
      const reply = liveClient.reply
      await desktop.tabs.greet(reply)
      await desktop.tabs.hydrateAll(reply)
      if (tabs) {
        await ask({ type: "tabs.save", tabs, active: active ?? tabs[0]!.id })
      }
    }

    const ask = async (message: ClientMessage) => {
      await dispatch(desktop.handlers, message, liveClient.reply)
    }

    const shutdown = () => {
      desktop.stop()
      agents.close()
      store.close()
    }

    const initialTabs: TabInfo[] = [
      { id: "t1", title: "Tab 1", project: proj, terminals: [], agent: "codex", model: "default", permissionMode: "default" },
      { id: "t2", title: "Tab 2", project: proj, terminals: [], agent: "antigravity", model: "default", permissionMode: "default" },
    ]
    await boot(initialTabs, "t1")

    const expectedRewoundGone = new Map<string, Set<string>>()
    const trace: string[] = []

    const activeForTab = (tabId: string): LiveFakeSession | undefined => {
      const sid = desktop.store.thread(tabId).sessionId
      if (!sid) return undefined
      return [...codexDriver.activeSessions, ...agyDriver.activeSessions].find((s) => s.sessionId === sid)
    }

    const assertAllInvariants = async (when: string) => {
      const freshClient = new ShadowDesktopClient(clients)
      const freshReply = freshClient.reply
      await desktop.tabs.greet(freshReply)
      await desktop.tabs.hydrateAll(freshReply)

      for (const tab of desktop.store.saved.tabs) {
        const view = liveClient.tab(tab.id)
        const oracleRows = threadRows(view.items, view.busy)
        if (!Bun.deepEquals(view.rows, oracleRows)) {
          throw new Error(`seed=${seed} (${when}) tab=${tab.id}: patched rows != threadRows oracle.\ntrace=${trace.join(" -> ")}`)
        }
        const ids = view.items.map((i) => i.id)
        if (new Set(ids).size !== ids.length) {
          throw new Error(`seed=${seed} (${when}) tab=${tab.id}: duplicate item IDs.\ntrace=${trace.join(" -> ")}`)
        }

        const thread = desktop.store.thread(tab.id)
        if (thread.sessionId && !view.busy) {
          const agentId = desktop.store.agentOf(tab.id)
          const storeItems = stripTransient(store.history(agentId, thread.sessionId))
          const liveItems = stripTransient(view.items)
          const freshItems = stripTransient(freshClient.tab(tab.id).items)
          const freshRows = threadRows(freshClient.tab(tab.id).items, freshClient.tab(tab.id).busy)

          if (!Bun.deepEquals(liveItems, storeItems)) {
            throw new Error(`seed=${seed} (${when}) tab=${tab.id}: live items != LoopStore.history.\ntrace=${trace.join(" -> ")}`)
          }
          if (!Bun.deepEquals(freshItems, storeItems)) {
            throw new Error(`seed=${seed} (${when}) tab=${tab.id}: fresh client greet items != LoopStore.history.\ntrace=${trace.join(" -> ")}`)
          }
          if (!Bun.deepEquals(freshClient.tab(tab.id).rows, freshRows)) {
            throw new Error(`seed=${seed} (${when}) tab=${tab.id}: fresh client rows != oracle.\ntrace=${trace.join(" -> ")}`)
          }

          const gone = expectedRewoundGone.get(tab.id)
          if (gone) {
            for (const item of [...liveItems, ...storeItems, ...freshItems]) {
              if (item.type === "user" && gone.has(item.text)) {
                throw new Error(`seed=${seed} (${when}) tab=${tab.id}: rewound message "${item.text}" resurrected!`)
              }
            }
          }
        }
      }
      freshClient.disconnect()
    }

    let msgNum = 1
    try {
      for (let step = 0; step < 25; step++) {
        const tabs = desktop.store.saved.tabs
        const tabId = rng.pick(tabs).id
        const view = liveClient.tab(tabId)
        const op = rng.int(0, 14)

        if (op <= 2) {
          const text = `msg-${step}-${msgNum++}`
          const followUp = view.busy ? rng.pick(["steer", "queue"] as const) : undefined
          trace.push(`send(${tabId},${text}${followUp ? `,${followUp}` : ""})`)
          await ask({ type: "session.send", tabId, text, ...(followUp ? { followUp } : {}) })
        } else if (op === 3 && view.busy) {
          const active = activeForTab(tabId)
          trace.push(`stream(${tabId})`)
          active?.streamDelta(`chunk-${step} `)
        } else if (op === 4 && view.busy) {
          const active = activeForTab(tabId)
          trace.push(`tool(${tabId})`)
          active?.emitTool(`Tool${step}`)
        } else if (op === 5 && view.busy) {
          const text = `steer-${step}-${msgNum++}`
          trace.push(`steer(${tabId},${text})`)
          await ask({ type: "session.send", tabId, text, followUp: "steer" })
        } else if (op === 6 && view.busy) {
          const active = activeForTab(tabId)
          trace.push(`finish(${tabId})`)
          active?.finishTurn()
          await Bun.sleep(0)
        } else if (op === 7 && view.busy) {
          trace.push(`interrupt(${tabId})`)
          await ask({ type: "session.interrupt", tabId })
        } else if (op === 8 && view.busy) {
          const active = activeForTab(tabId)
          active?.holdNextInterrupt()
          if (rng.bool(0.5)) active?.forceNextUnsent()
          trace.push(`forceStop(${tabId})`)
          await ask({ type: "session.interrupt", tabId })
          await ask({ type: "session.forceStop", tabId })
        } else if (op === 9 && !view.busy && desktop.store.thread(tabId).sessionId) {
          const title = `Title ${step}`
          trace.push(`rename(${tabId})`)
          await ask({ type: "thread.rename", tabId, title })
        } else if (op === 10 && !view.busy && desktop.store.thread(tabId).sessionId) {
          const users = view.items.filter((i): i is Extract<ThreadItem, { type: "user" }> => i.type === "user" && !i.steered && !i.selfStarted)
          if (users.length >= 2) {
            const victim = rng.pick(users.slice(1))
            trace.push(`rewind(${tabId},${victim.text})`)
            await ask({ type: "thread.rewind", tabId, messageId: victim.id, restoreFiles: false })
            let set = expectedRewoundGone.get(tabId)
            if (!set) {
              set = new Set()
              expectedRewoundGone.set(tabId, set)
            }
            set.add(victim.text)
          }
        } else if (op === 11 && !view.busy && desktop.store.thread(tabId).sessionId) {
          trace.push(`fork(${tabId})`)
          await ask({ type: "thread.fork", tabId })
        } else if (op === 12) {
          const nextActive = rng.pick(tabs).id
          trace.push(`switch(${nextActive})`)
          await ask({ type: "tabs.save", tabs, active: nextActive })
        } else if (op === 13 && step % 8 === 0) {
          trace.push(`clear(${tabId})`)
          await ask({ type: "thread.clear", tabId })
          expectedRewoundGone.delete(tabId)
        } else if (op === 14) {
          trace.push("restart")
          const snapshotBefore = tabs.map((t) => ({
            id: t.id,
            title: t.title,
            sessionId: desktop.store.thread(t.id).sessionId,
            busy: liveClient.tab(t.id).busy,
            items: stripTransient(liveClient.tab(t.id).items),
          }))
          shutdown()
          await boot()
          for (const prev of snapshotBefore) {
            const restartedThread = desktop.store.thread(prev.id)
            expect(desktop.store.tab(prev.id).title).toBe(prev.title)
            expect(restartedThread.sessionId).toBe(prev.sessionId)
            if (!prev.busy && prev.sessionId) {
              expect(stripTransient(liveClient.tab(prev.id).items)).toEqual(prev.items)
            }
          }
        }

        await assertAllInvariants(`step=${step}`)
      }

      for (const tab of desktop.store.saved.tabs) {
        const active = activeForTab(tab.id)
        if (active?.busy) active.finishTurn()
      }
      await Bun.sleep(0)
      for (const tab of desktop.store.saved.tabs) {
        const view = liveClient.tab(tab.id)
        expect(view.busy).toBe(false)
        expect(view.items.some((i) => (i.type === "permission" && !i.answered) || i.type === "question")).toBe(false)
      }
      await assertAllInvariants("end")
    } finally {
      shutdown()
    }
  }
}, 20_000)
