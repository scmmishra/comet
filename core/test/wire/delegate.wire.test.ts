import { afterEach, describe, expect, test } from "bun:test"
import type { TabInfo, ThreadItem } from "@comet/protocol"
import { startWireWorld, type WireTestWorld } from "./harness"

let world: WireTestWorld | undefined

afterEach(async () => {
  await world?.stop()
  world = undefined
})

const tab = (overrides: Partial<TabInfo> & Pick<TabInfo, "id" | "project">): TabInfo => ({
  title: "New session",
  terminals: [],
  agent: "codex",
  model: "default",
  permissionMode: "default",
  ...overrides,
})

const userTexts = (items: readonly ThreadItem[]) => items.flatMap((item) => (item.type === "user" ? [item.text] : []))
const doneTexts = (items: readonly ThreadItem[]) => items.flatMap((item) => (item.type === "text" && item.done ? [item.text] : []))

describe("delegate over the wire", () => {
  test("a task the agent stops waiting on sends its answer to the thread when it ends", async () => {
    world = await startWireWorld()
    const client = await world.connect()
    await client.waitFor(() => client.settings !== undefined, 5000, "initial greet")

    client.send({ type: "tabs.save", tabs: [tab({ id: "t1", project: world.repoDir })], active: "t1" })
    client.send({
      type: "session.send",
      tabId: "t1",
      text: '[call-mcp-abort 300 delegate {"agent":"codex","task":"[delay 1500 Found the bug]","title":"Look"}]',
    })

    await client.waitFor(() => doneTexts(client.tab("t1").items).some((t) => t.includes("MCP:delegate:")), 8000, "parent gives up on delegate")
    expect(doneTexts(client.tab("t1").items).some((t) => t.includes("Found the bug"))).toBe(false)

    await client.waitFor(() => {
      const view = client.tab("t1")
      return !view.busy && doneTexts(view.items).some((t) => t.includes("Found the bug"))
    }, 10_000, "task answer reaches the parent")

    const users = userTexts(client.tab("t1").items)
    expect(users.some((t) => /^Comet: .+ ended the task “Look”\.$/u.test(t))).toBe(true)
    expect(users.some((t) => t.includes("<comet-task>"))).toBe(false)
    client.assertConsistent("t1")
  }, 20_000)

  test("a task that ends while the agent waits answers the call and sends nothing later", async () => {
    world = await startWireWorld()
    const client = await world.connect()
    await client.waitFor(() => client.settings !== undefined, 5000, "initial greet")

    client.send({ type: "tabs.save", tabs: [tab({ id: "t1", project: world.repoDir })], active: "t1" })
    client.send({ type: "session.send", tabId: "t1", text: '[call-mcp delegate {"agent":"codex","task":"Quick one"}]' })

    await client.waitFor(() => {
      const view = client.tab("t1")
      return !view.busy && doneTexts(view.items).some((t) => t.includes("MCP:delegate:") && t.includes("Quick one"))
    }, 8000, "delegate answers in the call")

    await Bun.sleep(500)
    const view = client.tab("t1")
    expect(userTexts(view.items)).toHaveLength(1)
    expect(view.busy).toBe(false)
    client.assertConsistent("t1")
  }, 15_000)
})
