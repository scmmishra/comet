import { afterEach, describe, expect, test } from "bun:test"
import type { Subagent, TabInfo, ThreadItem } from "@comet/protocol"
import { existsSync } from "node:fs"
import { join } from "node:path"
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
  test.each([
    ["a task runs in the background", "call-mcp", "async"],
    ["a task whose wait the agent gives up on runs on", "call-mcp-abort 300", "wait"],
  ])("%s, and sends its answer to the thread when it ends", async (_, call, mode) => {
    world = await startWireWorld()
    const client = await world.connect()
    await client.waitFor(() => client.settings !== undefined, 5000, "initial greet")

    client.send({ type: "tabs.save", tabs: [tab({ id: "t1", project: world.repoDir })], active: "t1" })
    client.send({
      type: "session.send",
      tabId: "t1",
      text: `[${call} delegate {"agent":"codex","task":"[delay 1500 Found the bug]","title":"Look","mode":"${mode}"}]`,
    })

    await client.waitFor(() => doneTexts(client.tab("t1").items).some((t) => t.includes("MCP:delegate:")), 8000, "the call ends before the task")
    expect(doneTexts(client.tab("t1").items).some((t) => t.includes("Found the bug"))).toBe(false)

    await client.waitFor(() => {
      const view = client.tab("t1")
      return !view.busy && doneTexts(view.items).some((t) => t.includes("Found the bug"))
    }, 10_000, "task answer reaches the parent")

    const users = userTexts(client.tab("t1").items)
    expect(users.some((t) => /^Comet: The .+ subagent “Look” finished\.$/u.test(t))).toBe(true)
    expect(users.some((t) => t.includes("<comet-task>"))).toBe(false)
    expect(client.tab("t1").items.flatMap((item) => (item.type === "user" ? [item.task] : []))).toEqual([undefined, true])
    client.assertConsistent("t1")
  }, 20_000)

  test("an idle thread whose task runs can be stopped, also for a client that connects then, and shows no working row", async () => {
    world = await startWireWorld()
    const client = await world.connect()
    await client.waitFor(() => client.settings !== undefined, 5000, "initial greet")
    client.send({ type: "tabs.save", tabs: [tab({ id: "t1", project: world.repoDir })], active: "t1" })
    client.send({ type: "session.send", tabId: "t1", text: '[call-mcp delegate {"agent":"codex","task":"[slow]","title":"Look","mode":"async"}]' })
    const last = (of: typeof client) => of.received.flatMap((m) => (m.type === "session.event" && m.tabId === "t1" && m.event.kind === "status" ? [m.event] : [])).at(-1)
    const idle = (canStop: boolean) => (event: ReturnType<typeof last>) => event?.busy === false && event.canStop === canStop
    await client.waitFor(() => idle(true)(last(client)), 8000, "the turn ends while the task runs")
    const works = (of: typeof client) => of.tab("t1").rows.some((row) => row.type === "working")
    await client.waitFor(() => !works(client), 8000, "the rows after the status")
    client.assertConsistent("t1")

    const other = await world.connect()
    await other.waitFor(() => idle(true)(last(other)), 8000, "the catch-up")

    client.send({ type: "session.interrupt", tabId: "t1" })
    for (const each of [client, other]) {
      await each.waitFor(() => idle(false)(last(each)), 8000, "the task stops")
      expect(works(each)).toBe(false)
    }
  }, 30_000)

  test("a task that ends while the agent waits answers the call and sends nothing later", async () => {
    world = await startWireWorld()
    const client = await world.connect()
    await client.waitFor(() => client.settings !== undefined, 5000, "initial greet")

    client.send({ type: "tabs.save", tabs: [tab({ id: "t1", project: world.repoDir })], active: "t1" })
    client.send({ type: "session.send", tabId: "t1", text: '[call-mcp delegate {"agent":"codex","task":"Quick one","mode":"wait"}]' })

    await client.waitFor(() => {
      const view = client.tab("t1")
      return !view.busy && doneTexts(view.items).some((t) => t.includes("MCP:delegate:") && t.includes('"status": "completed"'))
    }, 8000, "delegate answers in the call")

    await Bun.sleep(500)
    const view = client.tab("t1")
    expect(userTexts(view.items)).toHaveLength(1)
    expect(view.busy).toBe(false)
    client.assertConsistent("t1")
  }, 15_000)

  test("a task reaches the gateway tools and the task tools, and none that needs a tab", async () => {
    world = await startWireWorld()
    const client = await world.connect()
    await client.waitFor(() => client.settings !== undefined, 5000, "initial greet")

    client.send({ type: "tabs.save", tabs: [tab({ id: "t1", project: world.repoDir })], active: "t1" })
    const taskAnswers = async (task: string, answer: string) => {
      client.send({ type: "session.send", tabId: "t1", text: `[call-mcp delegate ${JSON.stringify({ agent: "codex", task, mode: "wait" })}]` })
      await client.waitFor(() => !client.tab("t1").busy && doneTexts(client.tab("t1").items).some((t) => t.includes(answer)), 8000, answer)
    }
    await taskAnswers("[call-mcp mcp_search {}]", "MCP:mcp_search:No external MCP servers")
    await taskAnswers("[call-mcp task_status {}]", "MCP:task_status:")
    await taskAnswers("[call-mcp open_file {}]", "Tool open_file missing from MCP list")
  }, 20_000)

  test("a task's prompt for mcp_call reaches the parent's thread, and the user's answer reaches the task", async () => {
    world = await startWireWorld()
    const client = await world.connect()
    await client.waitFor(() => client.settings !== undefined, 5000, "initial greet")

    client.send({ type: "tabs.save", tabs: [tab({ id: "t1", project: world.repoDir })], active: "t1" })
    client.send({ type: "session.send", tabId: "t1", text: '[call-mcp delegate {"agent":"codex","task":"[elicit-comet mcp_call]","title":"Look"}]' })
    const permission = () => client.tab("t1").items.find((item) => item.type === "permission")
    await client.waitFor(() => permission() !== undefined, 8000, "the task's prompt")
    const asked = permission()!
    expect(asked).toMatchObject({ allowSession: false, detail: "Allow comet to run mcp_call?" })
    expect(asked.answered).toBeFalsy()

    client.send({ type: "permission.answer", tabId: "t1", requestId: asked.requestId, answer: "allow" })
    await client.waitFor(() => doneTexts(client.tab("t1").items).some((t) => t.includes('Elicitation:{"action":"accept"')), 10_000, "the task goes on with the answer")
  }, 20_000)

  test("a worktree stays while another thread's task works in it, and goes once that has ended", async () => {
    world = await startWireWorld()
    const client = await world.connect(), main = tab({ id: "t1", title: "Fix the login", project: world.repoDir, permissionMode: "acceptEdits" })
    client.send({ type: "tabs.save", tabs: [main], active: "t1" })
    client.send({ type: "session.send", tabId: "t1", text: '[call-mcp delegate {"agent":"codex","task":"[slow]","title":"Look","mode":"async","isolation":"worktree"}]' })
    const { id, dir } = await client.waitFor(() => [...client.tab("t1").subagents.values()].find((s) => s.status === "running" && s.dir), 8000, "the task in its worktree")
    client.send({ type: "tabs.save", tabs: [main, tab({ id: "t2", project: dir! })], active: "t2" })
    await expect(client.request({ type: "worktree.check", tabId: "t2" })).rejects.toThrow("The subagent “Look” of the thread “Fix the login” still works in this worktree.")
    await expect(client.request({ type: "worktree.remove", tabId: "t2" })).rejects.toThrow("still works in this worktree")
    expect(existsSync(join(dir!, "README.md"))).toBe(true)

    client.send({ type: "tasks.stop", tabId: "t1", ids: [id] })
    await client.waitFor(() => client.tab("t1").subagents.get(id)?.status === "stopped", 8000, "the task stops")
    client.send({ type: "worktree.remove", tabId: "t2" })
    await client.waitFor(() => client.received.some((m) => m.type === "worktree.removed"), 8000, "the removal")
    expect(existsSync(dir!)).toBe(false)
  }, 30_000)

  test("a message to a task shows among its steps as it was written, live and once the task is an earlier one", async () => {
    world = await startWireWorld()
    const client = await world.connect()
    client.send({ type: "tabs.save", tabs: [tab({ id: "t1", project: world.repoDir })], active: "t1" })
    await client.runTurn("t1", '[call-mcp delegate {"agent":"codex","task":"Quick one","title":"Look","mode":"wait"}]')
    const id = [...client.tab("t1").subagents.keys()][0]!
    await client.runTurn("t1", `[call-mcp task_send {"task":"${id}","message":"And another","outputSchema":{"type":"object"}}]`)
    const task = () => client.tab("t1").subagents.get(id)
    await client.waitFor(() => task()?.status !== "running" && userTexts(task()?.items ?? []).length > 0 && !client.tab("t1").busy, 8000, "the follow-up")
    expect(userTexts(task()!.items)).toEqual(["And another"])
    await client.waitFor(() => client.tab("t1").items.some((item) => item.type === "user" && item.task) && !client.tab("t1").busy, 8000, "its report")
    client.send({ type: "session.send", tabId: "t1", text: "Thanks" })
    await client.waitFor(() => client.tab("t1").earlier.length > 0, 8000, "the record")
    const { subagent } = await client.request({ type: "subagent.load", tabId: "t1", id }) as { subagent: Subagent }
    expect([subagent.prompt, userTexts(subagent.items)]).toEqual(["Quick one", ["And another"]])
  }, 20_000)

  test("a task goes on in a new tab once it has ended, in its own worktree, and stays as it was", async () => {
    world = await startWireWorld()
    const client = await world.connect(), t1 = tab({ id: "t1", project: world.repoDir, permissionMode: "auto" })
    client.send({ type: "tabs.save", tabs: [t1], active: "t1" })
    client.send({ type: "session.send", tabId: "t1", text: '[call-mcp delegate {"agent":"codex","task":"[delay 1500 Found the bug]","title":"Look","mode":"async","isolation":"worktree"}]' })
    const task = () => [...client.tab("t1").subagents.values()][0]!, fork = () => client.request({ type: "thread.fork", tabId: "t1", subagentId: task().id })
    await client.waitFor(task, 8000, "the task")
    await expect(fork()).rejects.toThrow("still working")
    const ended = await client.waitFor(() => task().status === "completed" && !client.tab("t1").busy && task(), 8000, "the task ends")
    client.send({ type: "thread.fork", tabId: "t1", subagentId: ended.id })
    const { agent, threadId, title, project } = await client.waitFor(() => client.forked[0], 5000, "the fork")
    expect([agent, title, project]).toEqual(["codex", "Look", ended.dir])
    client.send({ type: "tabs.save", tabs: [t1, tab({ id: "t2", project: project!, title })], active: "t2" })
    client.send({ type: "thread.resume", tabId: "t2", agent, threadId })
    await client.waitFor(() => doneTexts(client.tab("t2").items).includes("Reply: Found the bug"), 8000, "the copy's history")
    const source = { forkedFrom: client.tab("t1").sessionId, forkedFromAgent: "codex" }
    expect(client.received.findLast((m) => m.type === "session.history" && m.tabId === "t2")).toMatchObject(source)
    client.send({ type: "project.get", project: project!, part: "threads" })
    const listed = () => client.received.flatMap((m) => (m.type === "project" && m.part === "threads" ? m.value : [])).findLast((t) => t.id === threadId)
    expect(await client.waitFor(listed, 5000, "the copy in the list")).toMatchObject(source)
    await client.runTurn("t2", "Go on")
    expect(await client.request({ type: "subagent.load", tabId: "t1", id: ended.id })).toMatchObject({ subagent: ended })
    expect(client.errors.map((e) => e.message).filter((m) => !m.includes("still working"))).toEqual([])
  }, 30_000)

  test("a task leaves the list on the next turn for the earlier record, whose items load on request, and a client hears it with no session open, also after the core restarts", async () => {
    world = await startWireWorld()
    const client = await world.connect(), old = await world.connect({ minProtocol: 1, protocol: 1 })
    client.send({ type: "tabs.save", tabs: [tab({ id: "t1", project: world.repoDir })], active: "t1" })
    client.send({ type: "session.send", tabId: "t1", text: '[call-mcp delegate {"agent":"codex","task":"Quick one","title":"Look","mode":"wait"}]' })
    const ended = await client.waitFor(() => !client.tab("t1").busy && [...client.tab("t1").subagents.values()].find((s) => s.status === "completed"), 8000, "the task ends")
    expect(client.tab("t1").earlier).toEqual([])

    client.send({ type: "session.send", tabId: "t1", text: "Thanks" })
    await client.waitFor(() => client.tab("t1").earlier.length > 0, 8000, "the record")
    const { items: _, prompt, ...meta } = ended
    expect(prompt).toBe("Quick one")
    expect(client.tab("t1").earlier).toEqual([meta])
    expect(client.tab("t1").subagents.size).toBe(0)
    expect(await client.request({ type: "subagent.load", tabId: "t1", id: meta.id })).toMatchObject({ type: "subagent.loaded", tabId: "t1", subagent: ended })
    await expect(client.request({ type: "subagent.load", tabId: "t1", id: "thr_none" })).rejects.toThrow("Comet could not find that subagent in this thread.")
    expect(old.closed).toBe(false)

    const attached = async (label: string) => {
      const other = await world!.connect()
      await other.waitFor(() => other.tab("t1").earlier.length > 0, 8000, label)
      expect([other.tab("t1").earlier, other.tab("t1").subagents.size]).toEqual([[meta], 0])
      return other
    }
    await attached("the record of the open session")
    await client.waitFor(() => !client.tab("t1").busy, 8000, "the second turn ends")
    await world.restart()
    const later = await attached("the record with no session open")
    expect(await later.request({ type: "subagent.load", tabId: "t1", id: meta.id })).toMatchObject({ type: "subagent.loaded", subagent: ended })
  }, 20_000)
})
