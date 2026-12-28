import { afterEach, describe, expect, test } from "bun:test"
import { encodePtyInput, encodePtyTaken, type CoreMessage, type TabInfo, type ThreadItem } from "@comet/protocol"
import { existsSync, statSync } from "node:fs"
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

const userMessages = (items: readonly ThreadItem[]) => items.filter((item): item is Extract<ThreadItem, { type: "user" }> => item.type === "user")
const textMessages = (items: readonly ThreadItem[]) => items.filter((item): item is Extract<ThreadItem, { type: "text" }> => item.type === "text")
const changeItems = (items: readonly ThreadItem[]) => items.filter((item): item is Extract<ThreadItem, { type: "changes" }> => item.type === "changes")

describe("Wire Protocol v2 black-box suite", () => {
  test("Journey 1: takes clients only over an owner-only socket, correlates reqId replies, and supports cancel", async () => {
    world = await startWireWorld()
    expect(statSync(world.socket).mode & 0o777).toBe(0o600)
    expect((await fetch("http://localhost/", { unix: world.socket })).status).toBe(426)
    expect((await fetch("http://localhost/project-icon", { unix: world.socket })).status).toBe(426)

    const client = await world.connect()
    await client.waitFor(() => client.settings !== undefined, 5000, "settings handshake")

    const found = await client.request<Extract<CoreMessage, { type: "files.found" }>>({
      type: "files.search",
      project: world.repoDir,
      query: "README",
    })
    expect(found.type).toBe("files.found")
    expect(found.paths).toContain("README.md")

    client.send({ type: "files.search", project: world.repoDir, query: "README", reqId: "to-cancel" })
    client.send({ type: "cancel", reqId: "to-cancel" })
    await Bun.sleep(50)
    expect(client.errors).toEqual([])
  }, 15_000)

  test("Journey 2: streams Codex turns with incremental row patches and hydrates after core restart", async () => {
    world = await startWireWorld()
    const client = await world.connect()
    await client.waitFor(() => client.settings !== undefined, 5000, "initial greet")

    const t1 = tab({ id: "t1", project: world.repoDir, agent: "codex" })
    client.send({ type: "tabs.save", tabs: [t1], active: "t1" })
    client.send({ type: "session.send", tabId: "t1", text: "Hello Codex" })

    await client.waitFor(() => {
      const view = client.tab("t1")
      return !view.busy && textMessages(view.items).some((m) => m.done && m.text.includes("Reply: Hello Codex"))
    }, 8000, "Codex turn completion")

    const view = client.tab("t1")
    expect(view.sessionId).toBeTruthy()
    expect(view.rowPatches).toBeGreaterThan(0)
    client.assertConsistent("t1")
    const thought = view.items.find((i) => i.type === "thinking")!
    const fold = await client.waitFor(() => view.rows.find((row) => row.type === "fold"), 8000, "the finished turn's fold")
    expect(fold).toMatchObject({ rows: [{ type: "item", id: thought.id }] })
    const sessionBeforeRestart = view.sessionId!

    await world.restart()
    const reconnected = await world.connect()
    await reconnected.waitFor(() => {
      const restored = reconnected.tab("t1")
      return restored.items.some((i) => i.type === "user" && i.text === "Hello Codex") && restored.rows.length > 0
    }, 8000, "restarted hydration")

    const restoredView = reconnected.tab("t1")
    expect(userMessages(restoredView.items).map((u) => u.text)).toEqual(["Hello Codex"])
    expect(textMessages(restoredView.items).some((t) => t.text.includes("Reply: Hello Codex"))).toBe(true)
    expect(reconnected.tabs.some((t) => t.id === "t1")).toBe(true)
    reconnected.assertConsistent("t1")
    expect(reconnected.tab("t1").sessionId ?? sessionBeforeRestart).toBe(sessionBeforeRestart)
  }, 15_000)

  test("Journey 3: delivers mid-turn Codex steer and handles interrupt cleanly", async () => {
    world = await startWireWorld()
    const client = await world.connect()
    await client.waitFor(() => client.settings !== undefined, 5000, "initial greet")

    client.send({ type: "tabs.save", tabs: [tab({ id: "t1", project: world.repoDir, agent: "codex" })], active: "t1" })
    client.send({ type: "session.send", tabId: "t1", text: "[slow]" })
    await client.waitFor(() => {
      const view = client.tab("t1")
      return view.busy && textMessages(view.items).some((t) => t.text.includes("Working..."))
    }, 8000, "slow turn streaming")

    client.send({ type: "session.send", tabId: "t1", text: "steer-now", followUp: "steer" })
    await client.waitFor(() => {
      const view = client.tab("t1")
      return !view.busy && textMessages(view.items).some((t) => t.done && t.text.includes("steered: steer-now"))
    }, 8000, "steered completion")

    client.send({ type: "session.send", tabId: "t1", text: "[slow]" })
    await client.waitFor(() => {
      const view = client.tab("t1")
      return view.busy && textMessages(view.items).filter((t) => !t.done).some((t) => t.text.includes("Working..."))
    }, 8000, "second slow turn")

    client.send({ type: "session.interrupt", tabId: "t1" })
    await client.waitFor(() => {
      const view = client.tab("t1")
      return !view.busy && view.items.filter((i) => i.type === "result").some((r) => r.type === "result" && r.stopped === true)
    }, 8000, "interrupted result")
    expect(textMessages(client.tab("t1").items).at(-1)).toMatchObject({ text: "Working...", done: true, interrupted: true, interruptedReason: "stopped" })
    client.assertConsistent("t1")
  }, 15_000)

  test("Journey 4: completes permission request/answer round-trip on Codex", async () => {
    world = await startWireWorld()
    const client = await world.connect()
    await client.waitFor(() => client.settings !== undefined, 5000, "initial greet")

    client.send({
      type: "tabs.save",
      tabs: [tab({ id: "t1", project: world.repoDir, agent: "codex", permissionMode: "default" })],
      active: "t1",
    })
    client.send({ type: "session.send", tabId: "t1", text: "[ask-permission]" })

    const perm = await client.waitFor(() => {
      return client.tab("t1").items.find((i): i is Extract<ThreadItem, { type: "permission" }> => i.type === "permission" && !i.answered)
    }, 8000, "permission prompt")

    client.send({ type: "permission.answer", tabId: "t1", requestId: perm.requestId, answer: "allow" })

    await client.waitFor(() => {
      const view = client.tab("t1")
      return !view.busy && textMessages(view.items).some((t) => t.done && t.text.includes("Decision: accept"))
    }, 8000, "post-permission completion")

    client.assertConsistent("t1")
    const answered = client.tab("t1").items.find((i) => i.id === perm.id)
    expect(answered?.type === "permission" && answered.answered).toBe(true)
  }, 15_000)

  test("Journey 5: caches review by rev and restores files via Git checkpoints on Codex rewind", async () => {
    world = await startWireWorld({ "app.txt": "v0\n" })
    const client = await world.connect()
    await client.waitFor(() => client.settings !== undefined, 5000, "initial greet")

    client.send({ type: "tabs.save", tabs: [tab({ id: "t1", project: world.repoDir, agent: "codex" })], active: "t1" })

    client.send({ type: "session.send", tabId: "t1", text: "[edit app.txt=v1]" })
    await client.waitFor(() => !client.tab("t1").busy && changeItems(client.tab("t1").items).length >= 1, 8000, "turn 1 changes")
    expect(world.readRepoFile("app.txt")).toBe("v1")

    client.send({ type: "session.send", tabId: "t1", text: "[edit app.txt=v2]" })
    await client.waitFor(() => !client.tab("t1").busy && changeItems(client.tab("t1").items).length >= 2, 8000, "turn 2 changes")
    expect(world.readRepoFile("app.txt")).toBe("v2")

    const review1 = await client.request<Extract<CoreMessage, { type: "review" }>>({
      type: "review.get",
      tabId: "t1",
      scope: "git",
    })
    expect(review1.files.some((f) => f.path === "app.txt")).toBe(true)
    expect(review1.rev).toBeTruthy()

    const review2 = await client.request<Extract<CoreMessage, { type: "review" }>>({
      type: "review.get",
      tabId: "t1",
      scope: "git",
      rev: review1.rev,
    })
    expect(review2.unchanged).toBe(true)

    const turn2User = userMessages(client.tab("t1").items)[1]!
    client.send({ type: "thread.rewind", tabId: "t1", messageId: turn2User.id, restoreFiles: true })
    await client.waitFor(
      () => client.rewound.length >= 1 && userMessages(client.tab("t1").items).length === 1,
      8000,
      "Codex rewind completion",
    )
    expect(world.readRepoFile("app.txt")).toBe("v1")
    client.assertConsistent("t1")

    await world.restart()
    const afterRestart = await world.connect()
    await afterRestart.waitFor(() => userMessages(afterRestart.tab("t1").items).length === 1, 8000, "rewound hydration")
    expect(userMessages(afterRestart.tab("t1").items).map((u) => u.text)).toEqual(["[edit app.txt=v1]"])
  }, 15_000)

  test("Journey 6: Antigravity mirror-backed rename, fork, rewind+restore, continuation rekey, and restart", async () => {
    world = await startWireWorld({ "agy.txt": "zero\n" })
    const client = await world.connect()
    await client.waitFor(() => client.settings !== undefined, 5000, "initial greet")

    client.send({ type: "tabs.save", tabs: [tab({ id: "t1", project: world.repoDir, agent: "antigravity" })], active: "t1" })

    client.send({ type: "session.send", tabId: "t1", text: "[edit agy.txt=one]" })
    await client.waitFor(() => !client.tab("t1").busy && changeItems(client.tab("t1").items).length >= 1, 8000, "agy turn 1")
    expect(world.readRepoFile("agy.txt")).toBe("one")
    const firstSessionId = client.tab("t1").sessionId!
    expect(firstSessionId).toBeTruthy()

    client.send({ type: "session.send", tabId: "t1", text: "[edit agy.txt=two]" })
    await client.waitFor(() => !client.tab("t1").busy && changeItems(client.tab("t1").items).length >= 2, 8000, "agy turn 2")
    expect(world.readRepoFile("agy.txt")).toBe("two")

    client.send({ type: "thread.rename", tabId: "t1", title: "Renamed Agy" })
    await client.waitFor(() => client.tab("t1").title === "Renamed Agy", 5000, "rename broadcast")

    client.send({ type: "thread.fork", tabId: "t1" })
    const forked = await client.waitFor(() => client.forked[0], 5000, "fork event")
    expect(forked.agent).toBe("antigravity")

    const t2 = tab({ id: "t2", project: world.repoDir, agent: "antigravity", title: forked.title })
    client.send({ type: "tabs.save", tabs: [tab({ id: "t1", project: world.repoDir, agent: "antigravity", title: "Renamed Agy" }), t2], active: "t1" })
    client.send({ type: "thread.resume", tabId: "t2", agent: "antigravity", threadId: forked.threadId })
    await client.waitFor(() => userMessages(client.tab("t2").items).length === 2, 8000, "forked history load")

    const turn2User = userMessages(client.tab("t1").items)[1]!
    client.send({ type: "thread.rewind", tabId: "t1", messageId: turn2User.id, restoreFiles: true })
    await client.waitFor(
      () => client.rewound.length >= 1 && userMessages(client.tab("t1").items).length === 1,
      8000,
      "Antigravity rewind",
    )
    expect(world.readRepoFile("agy.txt")).toBe("one")

    client.send({ type: "session.send", tabId: "t1", text: "Continue after rewind" })
    await client.waitFor(() => {
      const view = client.tab("t1")
      return !view.busy && textMessages(view.items).some((t) => t.done && t.text.includes("Context Agy: Continue after rewind"))
    }, 8000, "continuation turn")

    const view = client.tab("t1")
    expect(view.sessionId).toBeTruthy()
    expect(view.sessionId).not.toBe(firstSessionId)
    client.assertConsistent("t1")

    await world.restart()
    const reconnected = await world.connect()
    await reconnected.waitFor(() => userMessages(reconnected.tab("t1").items).length === 2, 8000, "restarted agy hydration")
    expect(reconnected.tab("t1").title).toBe("Renamed Agy")
    expect(userMessages(reconnected.tab("t1").items).map((u) => u.text)).toEqual(["[edit agy.txt=one]", "Continue after rewind"])
    reconnected.assertConsistent("t1")
  }, 15_000)

  test("Journey 7: handles cross-agent handoff, /mcp tool calls, and open_file over HTTP", async () => {
    world = await startWireWorld({ "README.md": "# Hello\n" })
    const client = await world.connect()
    await client.waitFor(() => client.settings !== undefined, 5000, "initial greet")

    client.send({ type: "tabs.save", tabs: [tab({ id: "t1", project: world.repoDir, agent: "antigravity" })], active: "t1" })
    client.send({ type: "session.send", tabId: "t1", text: "Start on Antigravity" })
    await client.waitFor(() => {
      const view = client.tab("t1")
      return !view.busy && textMessages(view.items).some((t) => t.done && t.text.includes("Agy: Start on Antigravity"))
    }, 8000, "initial Antigravity turn")

    client.send({ type: "tabs.save", tabs: [tab({ id: "t1", project: world.repoDir, agent: "codex" })], active: "t1" })
    client.send({ type: "session.send", tabId: "t1", text: '[call-mcp list_agents {}]' })

    await client.waitFor(() => {
      const view = client.tab("t1")
      return !view.busy && textMessages(view.items).some((t) => t.done && t.text.includes("HANDOFF:MCP:list_agents:"))
    }, 8000, "handoff + list_agents MCP call")

    const view = client.tab("t1")
    const handoff = view.items.find((i): i is Extract<ThreadItem, { type: "handoff" }> => i.type === "handoff")
    expect(handoff).toBeDefined()
    expect(handoff?.from.agent).toBe("antigravity")
    expect(handoff?.to.agent).toBe("codex")
    const mcpReply = textMessages(view.items).find((t) => t.text.includes("HANDOFF:MCP:list_agents:"))
    expect(mcpReply?.text).toContain('"agents"')

    client.send({ type: "session.send", tabId: "t1", text: '[call-mcp open_file {"path":"README.md","line":1}]' })
    const shown = await client.waitFor(() => client.fileShows[0], 8000, "open_file file.show")
    expect(shown.path.endsWith("README.md")).toBe(true)
    expect(shown.line).toBe(1)
    await client.waitFor(() => !client.tab("t1").busy, 5000, "open_file turn idle")
    client.assertConsistent("t1")
    const late = await world.connect()
    await late.waitFor(() => late.tab("t1").items.some((i) => i.type === "tool" && i.name === "comet.open_file"), 8000, "the call in the history of a client that was away")
    expect(late.fileShows).toEqual([])
    expect(late.tab("t1").items.find((i) => i.type === "tool" && i.name === "comet.open_file")).toMatchObject({ opened: { kind: "file", path: "README.md", line: 1 }, result: { isError: false } })
  }, 15_000)

  test("open_file opens a file from the worktree the thread is about to move to", async () => {
    world = await startWireWorld({ "README.md": "# Hello\n" })
    const side = join(world.repoDir, "..", "side"), project = world.repoDir
    world.git("worktree", "add", "-b", "side", side)
    const client = await world.connect()
    await client.waitFor(() => client.settings !== undefined, 5000, "initial greet")
    client.send({ type: "tabs.save", tabs: [tab({ id: "t1", project, agent: "codex" })], active: "t1" })
    const call = async (tool: string, args: Record<string, unknown>) => {
      client.send({ type: "session.send", tabId: "t1", text: `[call-mcp ${tool} ${JSON.stringify(args)}]` })
      await client.waitFor(() => !client.tab("t1").busy && textMessages(client.tab("t1").items).some((t) => t.done && t.text.includes(`MCP:${tool}:`)), 8000, tool)
    }
    // A task that runs holds the move past the end of the turn that asked for it.
    await call("delegate", { agent: "codex", task: "[slow]", title: "Look", mode: "async" })
    await call("move_to_worktree", { path: side })
    await call("open_file", { path: "README.md", line: 1 })
    const fresh = await world.connect()
    await fresh.waitFor(() => fresh.tabs.length > 0, 5000, "tabs")
    expect(fresh.tabs[0]!.project).toBe(project)
    expect(client.fileShows.at(-1)).toEqual({ type: "file.show", tabId: "t1", path: join(side, "README.md"), line: 1 })
  }, 20_000)

  test("Journey 7b: hands the visuals of a thread to the next agent as text", async () => {
    world = await startWireWorld({ "README.md": "# Hello\n" })
    const client = await world.connect()
    await client.waitFor(() => client.settings !== undefined, 5000, "initial greet")

    client.send({ type: "tabs.save", tabs: [tab({ id: "t1", project: world.repoDir, agent: "antigravity" })], active: "t1" })
    const shown = { title: "Late replies", parts: [{ type: "table", columns: ["Inbox", "Late"], rows: [["Sales", 41]] }, { type: "actions", options: ["Fix the sales inbox"] }] }
    client.send({ type: "session.send", tabId: "t1", text: `[call-mcp show ${JSON.stringify(shown)}]` })
    await client.waitFor(() => !client.tab("t1").busy && client.tab("t1").items.some((i) => i.type === "visual"), 8000, "a visual on Antigravity")

    client.send({ type: "tabs.save", tabs: [tab({ id: "t1", project: world.repoDir, agent: "codex" })], active: "t1" })
    client.send({ type: "session.send", tabId: "t1", text: "[read-prompt]" })
    const heard = await client.waitFor(() => (client.tab("t1").busy ? undefined : textMessages(client.tab("t1").items).find((t) => t.done && t.text.includes("<comet-handoff>"))), 8000, "the prompt Codex got")
    expect(heard.text).toContain("[Visual]\nLate replies\n| Inbox | Late |\n| :-- | --: |\n| Sales | 41 |\nButtons:\n- Fix the sales inbox\n")
  }, 15_000)

  test("Journey 7c: compacts a Codex thread on /compact with more text, and shows a note beside the compaction", async () => {
    world = await startWireWorld({ "README.md": "# Hello\n" })
    const client = await world.connect()
    await client.waitFor(() => client.settings !== undefined, 5000, "initial greet")
    client.send({ type: "tabs.save", tabs: [tab({ id: "t1", project: world.repoDir })], active: "t1" })
    client.send({ type: "session.send", tabId: "t1", text: "Hello" })
    await client.waitFor(() => !client.tab("t1").busy && textMessages(client.tab("t1").items).some((t) => t.done), 8000, "first turn")

    client.send({ type: "session.send", tabId: "t1", text: "/compact keep the plan" })
    await client.waitFor(() => !client.tab("t1").busy && userMessages(client.tab("t1").items).length === 2 && client.tab("t1").items.filter((i) => i.type === "result").length === 2, 8000, "compact turn")
    const { items, rows } = client.tab("t1"), shown = rows.slice(-2).map((row) => items.find((i) => i.id === row.id))
    expect(shown).toMatchObject([{ type: "notice", warning: true }, { type: "compaction", status: "done" }])
    client.assertConsistent("t1")
  }, 15_000)

  test("Journey 7d: says which speed Codex's settings give, and turns Fast off in an open thread when Standard is picked", async () => {
    world = await startWireWorld(undefined, { extraEnv: { FAKE_CODEX_CONFIG: JSON.stringify({ service_tier: "fast" }) } })
    const client = await world.connect()
    const models = () => client.agents.get("codex")?.models ?? []
    await client.waitFor(() => models().length > 0, 8000, "Codex's models")
    expect(models().map((m) => [m.value, m.fast, m.defaultFast])).toEqual([["default", true, true], ["gpt-6.1-sol", true, true], ["gpt-6-luna", false, undefined]])

    const speeds = () => textMessages(client.tab("t1").items).filter((m) => m.done).map((m) => m.text)
    const run = async (picked: Partial<TabInfo>, turns: number) => {
      client.send({ type: "tabs.save", tabs: [tab({ id: "t1", project: world!.repoDir, ...picked })], active: "t1" })
      client.send({ type: "session.send", tabId: "t1", text: "[speed]" })
      await client.waitFor(() => !client.tab("t1").busy && speeds().length === turns, 8000, `turn ${turns}`)
    }
    await run({}, 1)
    await run({ fast: false }, 2)
    await run({ fast: true }, 3)
    expect(speeds()).toEqual(["Speed: priority", "Speed: standard", "Speed: priority"])
  }, 15_000)

  test("Journey 7d2: says which speed and effort a project's own Codex settings give, which a turn there runs", async () => {
    world = await startWireWorld()
    world.writeRepoFile(".codex/config.json", JSON.stringify({ service_tier: "fast", model_reasoning_effort: "high" }))
    const client = await world.connect(), project = world.repoDir
    await client.waitFor(() => client.settings !== undefined, 5000, "initial greet")
    client.send({ type: "tabs.save", tabs: [tab({ id: "t1", project })], active: "t1" })
    const lists = (dir: string) => client.received.flatMap((m) => (m.type === "project" && m.part === "models" && m.project === dir ? [m.value] : []))
    const codexIn = (dir: string) => lists(dir).at(-1)?.codex?.map((m) => [m.value, m.defaultFast, m.defaultEffort])
    // Asked for or not, the list of an open project comes again once Codex has listed its models.
    await client.waitFor(() => codexIn(project)?.length, 8000, "the project's models")
    expect(codexIn(project)).toEqual([["default", true, "high"], ["gpt-6.1-sol", true, "low"], ["gpt-6-luna", undefined, "high"]])
    expect(client.agents.get("codex")!.models.some((m) => m.defaultFast)).toBe(false)
    client.send({ type: "project.get", project: world.home, part: "models" })
    await client.waitFor(() => codexIn(world!.home), 8000, "another folder's models")
    expect(codexIn(world.home)!.some(([, fast]) => fast)).toBe(false)
    expect(Object.keys(lists(world.home).at(-1)!)).toEqual(["codex"])

    client.send({ type: "session.send", tabId: "t1", text: "[speed]" })
    await client.waitFor(() => !client.tab("t1").busy && textMessages(client.tab("t1").items).some((m) => m.done && m.text === "Speed: priority"), 8000, "a Fast turn")
  }, 15_000)

  test("Journey 7e: names the model Codex runs with the context numbers, through a change in the middle of a turn", async () => {
    world = await startWireWorld()
    const client = await world.connect()
    await client.waitFor(() => client.settings !== undefined, 5000, "initial greet")
    client.send({ type: "tabs.save", tabs: [tab({ id: "t1", project: world.repoDir })], active: "t1" })
    client.send({ type: "session.send", tabId: "t1", text: "[reroute]" })
    // A reading can come again with the same name, so a repeat counts once.
    const named = () => client.received.flatMap((m) => (m.type === "session.event" && m.event.kind === "context" ? [m.event.reading?.model] : [])).filter((model, i, all) => model !== all[i - 1])
    await client.waitFor(() => named().length === 2, 8000, "both readings")
    expect(named()).toEqual(["GPT-6.1-Sol", "GPT-6-Luna"])
  }, 15_000)

  test("Journey 7f: Antigravity names models and modes as the picker does, and its plan usage goes when a message finds it signed out", async () => {
    world = await startWireWorld()
    const client = await world.connect()
    await client.waitFor(() => client.settings !== undefined, 5000, "initial greet")
    const agy = () => client.agents.get("antigravity")
    await client.waitFor(() => agy()?.version !== undefined, 8000, "the look at agy")
    client.send({ type: "usage.get" })
    await client.waitFor(() => agy()?.usage?.windows.length === 1, 8000, "the plan usage")

    client.send({ type: "tabs.save", tabs: [tab({ id: "t1", project: world.repoDir, agent: "antigravity", permissionMode: "bypassPermissions" })], active: "t1" })
    client.send({ type: "session.send", tabId: "t1", text: "Hello agy" })
    const named = () => client.received.flatMap((m) => (m.type === "session.event" && m.event.kind === "context" ? [m.event.reading?.model] : []))
    await client.waitFor(() => !client.tab("t1").busy && named().length > 0, 8000, "the first turn")
    expect(named()).toEqual(["Gemini Pro"])
    expect(agy()?.models.map((m) => m.label)).toContain("Gemini Pro")
    const notices = client.tab("t1").items.flatMap((i) => (i.type === "notice" ? [i.text] : []))
    expect(notices).toEqual(["Antigravity does not support Full access on this account, so Comet switched this thread to Supervised."])

    client.send({ type: "session.send", tabId: "t1", text: "[sign-out]" })
    await client.waitFor(() => client.tab("t1").items.some((i) => i.type === "error" && i.message.startsWith("Sign in to Antigravity")), 8000, "the sign-out")
    expect(agy()).toMatchObject({ state: "signed-out" })
    expect(agy()?.usage ?? undefined).toBeUndefined()
  }, 15_000)

  test("Journey 7g: an Antigravity skill has its file and shows only in its project", async () => {
    world = await startWireWorld()
    world.writeRepoFile(".agents/skills/ship/SKILL.md", "---\nname: ship\ndescription: Ships it\n---\n")
    const client = await world.connect()
    await client.waitFor(() => client.settings !== undefined, 5000, "initial greet")
    client.send({ type: "tabs.save", tabs: [tab({ id: "t1", project: world.repoDir, agent: "antigravity" })], active: "t1" })
    await client.runTurn("t1", "Hello agy")
    await client.waitFor(() => existsSync(join(world!.cometHome, "agents", "antigravity", "shared-commands.json")), 5000, "the saved commands")

    const skillsOf = (project: string) => {
      client.send({ type: "project.get", project, part: "skills" })
      return client.waitFor(() => client.received.flatMap((m) => (m.type === "project" && m.project === project && m.part === "skills" ? [m.value.antigravity] : [])).at(-1), 8000, "the skills")
    }
    const goal = { name: "goal", description: "Runs goal", builtin: true, ownProject: false, group: "Antigravity" }
    const path = join(world.repoDir, ".agents", "skills", "ship", "SKILL.md")
    expect(await skillsOf(world.repoDir)).toEqual([goal, { name: "ship", description: "Runs ship", path, ownProject: true, group: "Project" }])
    expect(await skillsOf(world.home)).toEqual([goal])
  }, 15_000)

  test("Journey 7i: a dev server Antigravity leaves running is in the background list, also for a client that comes later, until it ends", async () => {
    world = await startWireWorld()
    const client = await world.connect()
    await client.waitFor(() => client.settings !== undefined, 5000, "initial greet")
    client.send({ type: "tabs.save", tabs: [tab({ id: "t1", project: world.repoDir, agent: "antigravity" })], active: "t1" })
    await client.runTurn("t1", "[serve]")
    const lists = (of: typeof client) => of.received.flatMap((m) => (m.type === "session.event" && m.event.kind === "background" ? [m.event.tasks] : []))
    const server = [{ id: "server", label: "vite", startedAt: expect.any(Number), canStop: false }]
    expect(lists(client)).toEqual([server])
    const late = await world.connect()
    await late.waitFor(() => lists(late).length > 0, 8000, "the list on the second client")
    expect(lists(late)).toEqual([server])
    await client.runTurn("t1", "Stop the server")
    expect(lists(client)).toEqual([server, []])
  }, 15_000)

  test("Journey 7h: each step of Antigravity's own subagent says how it ended, with its output, and only its own words show as messages", async () => {
    world = await startWireWorld()
    const client = await world.connect()
    await client.waitFor(() => client.settings !== undefined, 5000, "initial greet")
    client.send({ type: "tabs.save", tabs: [tab({ id: "t1", project: world.repoDir, agent: "antigravity" })], active: "t1" })
    await client.runTurn("t1", "[subagent]")
    const subagent = await client.waitFor(() => [...client.tab("t1").subagents.values()].find((s) => s.status === "completed"), 8000, "the subagent's end")
    expect(subagent.items.flatMap((item) => (item.type === "tool" ? [[item.label, item.result]] : []))).toEqual([
      ["Read /repo/a.ts", { output: "export const a = 1", isError: false }],
      ["Failed bun", { output: "Command exited with code 1.\n\nCommand output:\n1 fail", isError: true }],
    ])
    expect(subagent.items.flatMap((item) => (item.type === "text" ? [item.text] : []))).toEqual(["One test fails."])
  }, 15_000)

  test("Journey 7j: a subagent's command that asks the user is no step of the thread, and the thread says when its request ran out", async () => {
    world = await startWireWorld()
    const client = await world.connect()
    await client.waitFor(() => client.settings !== undefined, 5000, "initial greet")
    client.send({ type: "tabs.save", tabs: [tab({ id: "t1", project: world.repoDir, agent: "antigravity" })], active: "t1" })
    await client.runTurn("t1", "[ask-permission]")
    const requests = client.received.flatMap((m) => (m.type === "session.event" && m.event.kind === "item" && m.event.item.type === "permission" ? [[m.event.item.detail, m.event.item.answered]] : []))
    expect(requests).toEqual([["echo hi", undefined], ["echo hi", true]])
    const { items, rows } = client.tab("t1"), notice = items.find((item) => item.type === "notice")
    expect(notice).toMatchObject({ text: "Antigravity stopped waiting for your approval, so it skipped this: echo hi", warning: true })
    expect(rows).toContainEqual({ type: "item", id: notice!.id })
    expect(items.filter((item) => item.type === "tool")).toEqual([])
  }, 15_000)

  test("Journey 7i: rewinding an Antigravity thread removes the files of the conversation it replaced, and no others", async () => {
    world = await startWireWorld()
    const client = await world.connect()
    await client.waitFor(() => client.settings !== undefined, 5000, "initial greet")
    client.send({ type: "tabs.save", tabs: ["t1", "t2"].map((id) => tab({ id, project: world!.repoDir, agent: "antigravity" })), active: "t1" })
    const filesOf = (sessionId: string) => join(world!.cometHome, "agents", "antigravity", "home", "antigravity-acp", "brain", sessionId)
    await client.runTurn("t2", "Another thread")
    await client.runTurn("t1", "One")
    await client.runTurn("t1", "Two")
    const [first, other] = [client.tab("t1").sessionId!, client.tab("t2").sessionId!]
    expect([first, other].map((id) => existsSync(filesOf(id)))).toEqual([true, true])

    const rewindTo = async (index: number) => {
      const count = client.rewound.length
      client.send({ type: "thread.rewind", tabId: "t1", messageId: userMessages(client.tab("t1").items)[index]!.id, restoreFiles: false })
      await client.waitFor(() => client.rewound.length > count, 8000, "the rewind")
    }
    await rewindTo(1)
    await client.waitFor(() => !existsSync(filesOf(first)), 5000, "the replaced files to go")
    await client.runTurn("t1", "Two again")
    const second = client.tab("t1").sessionId!
    expect(second).not.toBe(first)
    expect(existsSync(filesOf(second))).toBe(true)

    await rewindTo(0)
    await client.waitFor(() => !existsSync(filesOf(second)), 5000, "the files of the emptied thread to go")
    expect(existsSync(filesOf(other))).toBe(true)
    expect(client.errors).toEqual([])
  }, 20_000)

  test("Journey 8: exchanges binary PTY frames with a live terminal session", async () => {
    world = await startWireWorld()
    const client = await world.connect()
    await client.waitFor(() => client.settings !== undefined, 5000, "initial greet")

    client.send({
      type: "tabs.save",
      tabs: [tab({ id: "t1", project: world.repoDir, terminals: [{ id: "term-1", title: "sh" }] })],
      active: "t1",
    })
    await client.waitFor(() => client.recent.includes(world!.repoDir), 5000, "saved tab recent broadcast")

    client.send({ type: "terminal.open", id: "term-1", cols: 80, rows: 24 })
    await Bun.sleep(100)
    client.sendBinary(encodePtyInput("term-1", "echo comet-wire-pty\r"))
    await client.waitFor(() => (client.ptyOutput.get("term-1") ?? "").includes("comet-wire-pty"), 8000, "binary pty output")

    client.sendBinary(encodePtyTaken("term-1", 64))
    expect(client.ptyOutput.get("term-1")).toContain("comet-wire-pty")
  }, 15_000)
})
