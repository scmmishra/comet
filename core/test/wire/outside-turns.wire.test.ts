import { afterEach, expect, test } from "bun:test"
import type { TabInfo } from "@comet/protocol"
import { readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import type { ReferenceWireClient } from "./client"
import { startWireWorld, type WireTestWorld } from "./harness"

let world: WireTestWorld | undefined
afterEach(async () => { await world?.stop(); world = undefined })

// What `codex resume` in a terminal leaves behind: a turn in Codex's own record, with no id of Comet's.
function codexInTerminal(text: string) {
  const file = join(world!.cometHome, "fake-codex-state.json"), state = JSON.parse(readFileSync(file, "utf8"))
  const thread = Object.values<{ updatedAt: number; turns: object[] }>(state.threads)[0]!, now = Math.floor(Date.now() / 1000) + 1
  thread.turns.push({
    id: `turn-${text}`, status: "completed", error: null, startedAt: now, completedAt: now, durationMs: 5, itemsView: "full",
    items: [{ type: "userMessage", id: `ask-${text}`, clientId: null, content: [{ type: "text", text, text_elements: [] }] }, { type: "agentMessage", id: `reply-${text}`, text: `Reply: ${text}`, phase: null, completedAtMs: now * 1000 }],
  })
  thread.updatedAt = now
  writeFileSync(file, JSON.stringify(state))
}
const said = (client: ReferenceWireClient) => client.tab("t1").items.flatMap((i) => (i.type === "user" || i.type === "text" ? [i.text] : []))
const replied = (client: ReferenceWireClient, text: string) => client.waitFor(() => !client.tab("t1").busy && said(client).at(-1) === `Reply: ${text}`, 8000, `the reply to ${text}`)

test("a turn from the agent's own CLI shows above the next message, and in a thread that is opened again", async () => {
  world = await startWireWorld()
  const mac = await world.connect(), other = await world.connect()
  const t1: TabInfo = { id: "t1", title: "New session", project: world.repoDir, terminals: [], agent: "codex", model: "default", permissionMode: "default" }
  mac.send({ type: "tabs.save", tabs: [t1], active: "t1" })
  mac.send({ type: "session.send", tabId: "t1", text: "one" })
  await replied(mac, "one")

  // Comet notes how Codex's record stands right after its own turn.
  await Bun.sleep(300)
  codexInTerminal("outside")
  mac.send({ type: "session.send", tabId: "t1", text: "two" })
  await replied(mac, "two")
  const turns = (...texts: string[]) => texts.flatMap((text) => [text, `Reply: ${text}`])
  await mac.waitFor(() => said(mac).length === 6, 5000, "the turn from outside")
  expect(said(mac)).toEqual(turns("one", "outside", "two"))
  await other.waitFor(() => said(other).length === 6, 5000, "the same thread for the other client")
  expect(said(other)).toEqual(said(mac))

  await Bun.sleep(1_100)
  codexInTerminal("later")
  await world.restart()
  const again = await world.connect()
  await replied(again, "later")
  expect(again.received.flatMap((m) => (m.type === "session.history" ? [m.items.length] : []))).toHaveLength(2)
  expect(said(again)).toEqual(turns("one", "outside", "two", "later"))
  for (const client of [mac, other, again]) client.assertConsistent("t1")
  expect([mac, other, again].flatMap((client) => client.errors)).toEqual([])
}, 40_000)
