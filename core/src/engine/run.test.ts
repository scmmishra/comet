import { expect, test } from "bun:test"
import type { ThreadItem } from "@comet/protocol"
import { fakeAgent } from "../test-support"
import { SessionRuns, startRun, type RunOutcome } from "./run"

test("accumulates text.delta and thought.delta into subagent items and final outcome", async () => {
  const fake = fakeAgent("antigravity")
  const seen: ThreadItem[] = []
  const run = startRun(
    fake.make({ coreVersion: "0", publish: () => {}, compactIdle: () => false, presenter: { serverName: "comet", visual: () => undefined, opened: () => undefined, summary: () => undefined, label: (t, s) => s } }),
    "/repo",
    { settings: { agent: "antigravity", model: "default", permissionMode: "default" } },
    "Investigate",
    {
      item: (item) => seen.push(structuredClone(item)),
      request: () => {},
    },
  )
  const session = fake.sessions[0]!
  session.emit({ kind: "item", item: { type: "thinking", id: "th1", text: "First ", kind: "thought", label: "First" } })
  session.emit({ kind: "thought.delta", id: "th1", delta: "second line", label: "Heading" })
  session.emit({ kind: "thought.delta", id: "missing", delta: "ignored", label: "Nope" })

  session.emit({ kind: "item", item: { type: "text", id: "tx1", text: "Hello ", done: false } })
  session.emit({ kind: "text.delta", id: "tx1", delta: "world!" })
  session.emit({ kind: "text.delta", id: "th1", delta: "corrupt" })

  session.emit({ kind: "item", item: { type: "result", id: "r1", durationMs: 10, isError: false, stopped: true } })
  session.emit({ kind: "status", busy: false })
  const outcome = await run.done
  expect(outcome).toEqual({ status: "stopped", lastAnswer: "Hello world!" })
  expect(seen.findLast((item) => item.id === "th1")).toEqual({ type: "thinking", id: "th1", text: "First second line", kind: "thought", label: "Heading" })
  expect(seen.findLast((item) => item.id === "tx1")).toEqual({ type: "text", id: "tx1", text: "Hello world!", done: false })
  expect(seen.some((item) => item.id === "missing")).toBe(false)
})

test("accumulated streaming text serves as completed answer when result arrives", async () => {
  const fake = fakeAgent("antigravity")
  const run = startRun(
    fake.make({ coreVersion: "0", publish: () => {}, compactIdle: () => false, presenter: { serverName: "comet", visual: () => undefined, opened: () => undefined, summary: () => undefined, label: (t, s) => s } }),
    "/repo",
    { settings: { agent: "antigravity", model: "default", permissionMode: "default" } },
    "Go",
    { request: () => {} },
  )
  const session = fake.sessions[0]!
  session.emit({ kind: "item", item: { type: "text", id: "tx1", text: "Part 1 ", done: false } })
  session.emit({ kind: "text.delta", id: "tx1", delta: "Part 2" })
  session.emit({ kind: "item", item: { type: "result", id: "r1", durationMs: 5, isError: false } })
  session.emit({ kind: "status", busy: false })
  expect(await run.done).toEqual({ status: "completed", answer: "Part 1 Part 2", stopReasons: [] })
})

test("resolves an idle run without owedTurn as soon as last background subagent ends", async () => {
  const fake = fakeAgent("codex")
  let resolved = false
  const run = startRun(
    fake.make({ coreVersion: "0", publish: () => {}, compactIdle: () => false, presenter: { serverName: "comet", visual: () => undefined, opened: () => undefined, summary: () => undefined, label: (t, s) => s } }),
    "/repo",
    { settings: { agent: "codex", model: "default", permissionMode: "default" } },
    "Work in background",
    { request: () => {} },
  )
  void run.done.then(() => (resolved = true))
  const session = fake.sessions[0]!
  session.emit({
    kind: "subagent.meta",
    subagent: { id: "s1", description: "Helper", status: "running", background: true, startedAt: 1, toolUses: 0 },
  })
  session.emit({ kind: "item", item: { type: "text", id: "t1", text: "Subagent finished it.", done: true } })
  session.emit({ kind: "item", item: { type: "result", id: "r1", durationMs: 5, isError: false } })
  session.emit({ kind: "status", busy: false })
  await Bun.sleep(10)
  expect(resolved).toBe(false)

  session.emit({
    kind: "subagent.meta",
    subagent: { id: "s1", description: "Helper", status: "completed", background: true, startedAt: 1, endedAt: 20, toolUses: 0 },
  })
  expect(await run.done).toEqual({ status: "completed", answer: "Subagent finished it.", stopReasons: [] })

  let owedResolved = false
  const owedRun = startRun(
    fake.make({ coreVersion: "0", publish: () => {}, compactIdle: () => false, presenter: { serverName: "comet", visual: () => undefined, opened: () => undefined, summary: () => undefined, label: (t, s) => s } }),
    "/repo",
    { settings: { agent: "claude", model: "default", permissionMode: "default" } },
    "Work then wake",
    { request: () => {} },
  )
  void owedRun.done.then(() => (owedResolved = true))
  const claudeSession = fake.sessions[1]!
  claudeSession.emit({ kind: "subagent.meta", subagent: { id: "s2", description: "Helper", status: "running", background: true, startedAt: 1, toolUses: 0 } })
  claudeSession.emit({ kind: "item", item: { type: "text", id: "t2", text: "Before wake", done: true } })
  claudeSession.finish()
  const settleOwed = claudeSession.oweTurn()
  claudeSession.emit({ kind: "subagent.meta", subagent: { id: "s2", description: "Helper", status: "completed", background: true, startedAt: 1, endedAt: 10, toolUses: 0 } })
  await Bun.sleep(10)
  expect(owedResolved).toBe(false)
  settleOwed()
  expect(await owedRun.done).toEqual({ status: "completed", answer: "Before wake", stopReasons: [] })
})

test("defers events emitted synchronously during driver.open() until session is assigned", async () => {
  const requests: { id: string; session: unknown }[] = []
  let sentPrompts = 0
  const eagerDriver = {
    open(_dir: string, emit: (event: any) => void) {
      let busy = false
      const session = {
        get busy() { return busy },
        send() { sentPrompts++; emit({ kind: "item", item: { type: "text", id: "tx-after", text: "Done", done: true } }); emit({ kind: "status", busy: false }) },
        interrupt: async () => {},
        forceStop: () => false,
        configure: async () => {},
        answerPermission: () => {},
        answerQuestion: () => {},
        close: () => {},
      }
      emit({ kind: "status", busy: true })
      emit({ kind: "item", item: { type: "thinking", id: "th0", text: "Boot", kind: "thought", label: "Boot" } })
      emit({ kind: "item", item: { type: "permission", id: "p0", requestId: "r0", tool: "Bash", kind: "command", detail: "ls", allowSession: false } })
      busy = true
      return session
    },
  }
  const seen: ThreadItem[] = []
  const run = startRun(eagerDriver, "/repo", { settings: { agent: "codex", model: "default", permissionMode: "default" } }, "Go", {
    item: (item) => seen.push(item),
    request: (item, sess) => requests.push({ id: item.id, session: sess }),
  })
  expect(sentPrompts).toBe(1)
  expect(seen.map((i) => i.id)).toEqual(["th0", "tx-after"])
  expect(requests).toEqual([{ id: "p0", session: run.session }])
  expect(await run.done).toEqual({ status: "completed", answer: "Done", stopReasons: [] })

  let fatalSent = 0
  const failDuringOpen = {
    open(_dir: string, emit: (event: any) => void) {
      emit({ kind: "item", item: { type: "error", id: "e0", message: "boom" } })
      return {
        get busy() { return false },
        send() { fatalSent++ },
        interrupt: async () => {},
        forceStop: () => false,
        configure: async () => {},
        answerPermission: () => {},
        answerQuestion: () => {},
        close: () => {},
      }
    },
  }
  const failedRun = startRun(failDuringOpen, "/repo", { settings: { agent: "codex", model: "default", permissionMode: "default" } }, "Go", { request: () => {} })
  expect(fatalSent).toBe(0)
  expect(await failedRun.done).toEqual({ status: "failed", error: "boom" })
})

test("two runs on one session each report their own outcome, and startRun closes after its first", async () => {
  const fake = fakeAgent("codex")
  const driver = fake.make({ coreVersion: "0", publish: () => {}, compactIdle: () => false, presenter: { serverName: "comet", visual: () => undefined, opened: () => undefined, summary: () => undefined, label: (t, s) => s } })
  const settings = { agent: "codex", model: "default", permissionMode: "default" } as const
  const seen: ("began" | RunOutcome)[] = []
  const runs = new SessionRuns(driver, "/repo", { settings, onSessionId: () => {} }, { request: () => {}, began: () => seen.push("began"), ended: (outcome) => seen.push(outcome) })
  runs.send({ text: "Go" })
  const session = fake.sessions[0]!
  session.emit({ kind: "item", item: { type: "text", id: "t1", text: "First.", done: true } })
  session.finish()
  expect(seen).toEqual(["began", { status: "completed", answer: "First.", stopReasons: [] }])
  expect(runs.running).toBe(false)
  runs.stop()
  expect(fake.calls).toEqual(["send Go"])

  session.emit({ kind: "status", busy: true })
  expect(runs.running).toBe(true)
  session.finish()
  expect(seen.slice(2)).toEqual(["began", { status: "failed" }])
  runs.close()
  expect(fake.calls).toEqual(["send Go", "close"])
  expect(seen).toHaveLength(4)

  const once = startRun(driver, "/repo", { settings }, "Once", { request: () => {} })
  fake.sessions[1]!.emit({ kind: "item", item: { type: "text", id: "t2", text: "Only.", done: true } })
  fake.sessions[1]!.finish()
  expect(await once.done).toEqual({ status: "completed", answer: "Only.", stopReasons: [] })
  expect(fake.calls.slice(2)).toEqual(["send Once", "close"])
})

test("a turn the agent owed the last run does not end the next one", async () => {
  const fake = fakeAgent("claude")
  const driver = fake.make({ coreVersion: "0", publish: () => {}, compactIdle: () => false, presenter: { serverName: "comet", visual: () => undefined, opened: () => undefined, summary: () => undefined, label: (t, s) => s } })
  const ended: RunOutcome[] = []
  const runs = new SessionRuns(driver, "/repo", { settings: { agent: "claude", model: "default", permissionMode: "default" }, onSessionId: () => {} }, { request: () => {}, ended: (outcome) => ended.push(outcome) })
  runs.send({ text: "Go" })
  const session = fake.sessions[0]!, settleOwed = session.oweTurn()
  session.finish()
  runs.stop()
  expect(ended).toEqual([{ status: "stopped" }])
  session.emit({ kind: "status", busy: true })
  session.emit({ kind: "subagent.meta", subagent: { id: "s1", description: "Helper", status: "running", background: true, startedAt: 1, toolUses: 0 } })
  session.finish()
  settleOwed()
  await Bun.sleep(0)
  expect(ended).toHaveLength(1)
  expect(runs.running).toBe(true)
})

function openRuns(features: Parameters<typeof fakeAgent>[1] = ["steer"], held?: () => boolean, item?: (item: ThreadItem) => void) {
  const fake = fakeAgent("claude", features), ended: [RunOutcome, readonly string[]][] = []
  const driver = fake.make({ coreVersion: "0", publish: () => {}, compactIdle: () => false, presenter: { serverName: "comet", visual: () => undefined, opened: () => undefined, summary: () => undefined, label: (t, s) => s } })
  const runs = new SessionRuns(driver, "/repo", { settings: { agent: "claude", model: "default", permissionMode: "default" }, onSessionId: () => {} }, { request: () => {}, ...(held ? { held } : {}), ...(item ? { item } : {}), ended: (outcome, unread) => ended.push([outcome, unread]) })
  runs.send({ text: "Go" })
  const session = fake.sessions[0]!
  const say = (text: string) => session.emit({ kind: "item", item: { type: "text", id: text, text, done: true } })
  const stopTurn = () => session.emit({ kind: "item", item: { type: "result", id: "stopped", durationMs: 1, isError: false, stopped: true } })
  return { fake, runs, session, ended, say, stopTurn }
}

test("the watcher hears every message of the user, also one that comes while the run halts, and the run's answer leaves them out", async () => {
  const seen: string[] = [], { fake, runs, session, ended, stopTurn } = openRuns(["steer"], undefined, (item) => { if (item.type === "user") seen.push(item.text) })
  runs.steer({ text: "Hurry" })
  fake.slowInterrupt = true
  runs.stop()
  session.emit({ kind: "item", item: { type: "user", id: "s1", text: "Steered" } })
  stopTurn()
  session.emit({ kind: "status", busy: false })
  expect(seen).toEqual(["Go", "Hurry", "Steered"])
  expect(ended).toEqual([[{ status: "stopped" }, ["Steered"]]])
})

test("a queued message is the next turn of the open run, also after a turn the agent owed", async () => {
  const { fake, runs, session, ended, say } = openRuns()
  runs.send({ text: "Then this" })
  const settleOwed = session.oweTurn()
  session.finish()
  await Bun.sleep(0)
  expect(fake.calls).toEqual(["send Go"])
  settleOwed()
  await Bun.sleep(0)
  expect(fake.calls).toEqual(["send Go", "send Then this"])
  say("Done.")
  session.finish()
  expect(ended).toEqual([[{ status: "completed", answer: "Done.", stopReasons: [] }, []]])
})

test("a steer the agent hands back is the next turn, ahead of the queue", async () => {
  const { fake, runs, session, ended } = openRuns()
  runs.send({ text: "Queued" })
  runs.steer({ text: "Steered" })
  session.options.onUnsent!([{ id: "s1", text: "Steered" }])
  session.finish()
  await Bun.sleep(0)
  session.finish()
  await Bun.sleep(0)
  expect(fake.calls).toEqual(["send Go", "steer Steered", "send Steered", "send Queued"])
  expect(ended).toEqual([])
})

test("a turn the user stopped ends the run and drops the queue", async () => {
  const { fake, runs, session, ended, stopTurn } = openRuns()
  runs.send({ text: "Queued" })
  stopTurn()
  session.emit({ kind: "status", busy: false })
  await Bun.sleep(0)
  expect(ended).toEqual([[{ status: "stopped" }, ["Queued"]]])
  expect(fake.calls).toEqual(["send Go"])
})

test("an agent that goes on with an unread steer after an interrupt is interrupted again", async () => {
  for (const restart of [false, true]) {
    const { fake, runs, session, ended, stopTurn, say } = openRuns()
    fake.slowInterrupt = true
    if (restart) runs.restart({ text: "Instead" }); else runs.stop()
    stopTurn()
    session.emit({ kind: "item", item: { type: "user", id: "s1", text: "Steered" } })
    await Bun.sleep(0)
    expect(fake.calls).toEqual(["send Go", "interrupt", "interrupt"])
    session.options.onUnsent!([{ id: "s1", text: "Steered" }])
    stopTurn()
    session.emit({ kind: "status", busy: false })
    await Bun.sleep(0)
    if (!restart) { expect(ended).toEqual([[{ status: "stopped" }, ["Steered"]]]); continue }
    expect(fake.calls.slice(3)).toEqual(["send Instead"])
    session.finish()
    await Bun.sleep(0)
    expect(fake.calls.slice(4)).toEqual(["send Steered"])
    say("Done.")
    session.finish()
    expect(ended).toEqual([[{ status: "completed", answer: "Done.", stopReasons: [] }, []]])
  }
})

test("a steer the agent takes as a turn of its own stays in the run", () => {
  const { fake, runs, session, ended, say } = openRuns()
  const { steer } = runs.session
  runs.session.steer = (text) => { say("Waiting on the command."); session.finish(); steer!(text) }
  runs.steer({ text: "Hurry" })
  expect(ended).toEqual([])
  expect(runs.turnRuns).toBe(true)
  say("Done.")
  session.finish()
  expect(ended).toEqual([[{ status: "completed", answer: "Done.", stopReasons: [] }, []]])
  expect(fake.calls).toEqual(["send Go", "steer Hurry"])
})

test("a queued message the agent cannot take fails the run", async () => {
  const { fake, runs, session, ended } = openRuns()
  runs.send({ text: "Then this" })
  fake.failSend = true
  session.finish()
  await Bun.sleep(0)
  expect(ended).toEqual([[{ status: "failed", error: "the agent broke" }, []]])
})

test("a one-shot run ends with its first run, whatever its session hands back", async () => {
  const fake = fakeAgent("codex")
  const driver = fake.make({ coreVersion: "0", publish: () => {}, compactIdle: () => false, presenter: { serverName: "comet", visual: () => undefined, opened: () => undefined, summary: () => undefined, label: (t, s) => s } })
  const run = startRun(driver, "/repo", { settings: { agent: "codex", model: "default", permissionMode: "default" } }, "Go", { request: () => {} })
  fake.slowInterrupt = true
  run.stop()
  fake.sessions[0]!.options.onUnsent!([{ id: "u1", text: "Go" }])
  fake.sessions[0]!.emit({ kind: "status", busy: false })
  expect(await run.done).toEqual({ status: "stopped" })
  await Bun.sleep(0)
  expect(fake.calls).toEqual(["send Go", "interrupt", "close"])
})

const commands = (...ids: string[]) => ({ kind: "background" as const, tasks: ids.map((id) => ({ id, label: `run ${id}`, startedAt: 1 })) })

test("a run with an awaited command ends after the command leaves and the owed turn is settled", async () => {
  const { runs, session, ended, say } = openRuns()
  session.emit(commands("b1", "dev"))
  runs.setAwaited(["b1"], true)
  say("The tests run.")
  session.finish()
  expect(ended).toEqual([])
  const settleOwed = session.oweTurn()
  session.emit(commands("dev"))
  await Bun.sleep(0)
  expect(ended).toEqual([])
  settleOwed()
  await Bun.sleep(0)
  expect(ended).toEqual([[{ status: "completed", answer: "The tests run.", stopReasons: [] }, []]])
})

test("a turn the agent starts after an awaited command ends belongs to the run, which reports once", async () => {
  const { runs, session, ended, say } = openRuns()
  session.emit(commands("b1"))
  runs.setAwaited(["b1"], true)
  session.finish()
  const settleOwed = session.oweTurn()
  session.emit(commands())
  session.emit({ kind: "status", busy: true })
  settleOwed()
  await Bun.sleep(0)
  expect(ended).toEqual([])
  say("All tests pass.")
  session.finish()
  expect(ended).toEqual([[{ status: "completed", answer: "All tests pass.", stopReasons: [] }, []]])
})

test("a stopped run's marks do not hold the next run", () => {
  const { runs, session, ended } = openRuns()
  session.emit(commands("b1"))
  runs.setAwaited(["b1"], true)
  session.finish()
  runs.stop()
  runs.send({ text: "Something else" })
  session.finish()
  expect(ended).toHaveLength(2)
  expect(runs.background).toEqual([{ id: "b1", label: "run b1" }])
})

test("a held run stays open until its owner settles it, and takes a message meanwhile", async () => {
  let held = true
  const { fake, runs, session, ended, say } = openRuns(["steer"], () => held)
  session.finish()
  runs.send({ text: "Then this" })
  await Bun.sleep(0)
  expect(fake.calls).toEqual(["send Go", "send Then this"])
  held = false
  runs.settle()
  expect(ended).toEqual([])
  held = true
  say("Done.")
  session.finish()
  expect(ended).toEqual([])
  held = false
  runs.settle()
  expect(ended).toEqual([[{ status: "completed", answer: "Done.", stopReasons: [] }, []]])
})

test("a message is told once its turn ends, and not if the agent hands it back, a stop cuts the turn or the session goes away", async () => {
  for (const end of ["done", "failed", "back", "stopped", "closed", "exited"] as const) {
    const { runs, session, stopTurn } = openRuns(), heard: boolean[] = []
    runs.steer({ text: "News", told: (reached) => void heard.push(reached) })
    expect(heard).toEqual([])
    if (end === "failed") session.emit({ kind: "item", item: { type: "error", id: "e1", message: "Rate limited" } })
    if (end === "back") session.options.onUnsent!([{ id: "s1", text: "News" }])
    if (end === "stopped") runs.stop()
    if (end === "closed") runs.close()
    if (end === "exited") { session.options.onExit!("It exited."); session.emit({ kind: "item", item: { type: "error", id: "e1", message: "It exited." } }) }
    if (end === "stopped") stopTurn()
    else if (end !== "closed") session.finish()
    expect({ end, heard }).toEqual({ end, heard: end === "done" || end === "failed" ? [true] : [] })
    if (end !== "back") continue
    await Bun.sleep(0)
    expect(heard).toEqual([])
    session.finish()
    expect(heard).toEqual([true])
  }
})

test("a steer that ends the turn and starts the next tells what the ended turn read, whatever cuts the next one", () => {
  for (const cut of ["stop", "exit"] as const) {
    const { runs, session, ended } = openRuns(), heard: string[] = [], { steer } = runs.session
    const message = (text: string) => ({ text, told: (reached: boolean) => void heard.push(`${text} ${reached}`) })
    runs.steer(message("First"))
    runs.session.steer = (text) => { session.finish(); steer!(text) }
    runs.steer(message("Second"))
    expect(heard).toEqual(["First true"])
    expect(ended).toEqual([])
    if (cut === "stop") runs.stop()
    else { session.options.onExit!("It exited."); session.finish() }
    expect(heard).toEqual(["First true"])
    expect(ended).toHaveLength(1)
  }
})

test("a message is told at the end of its own turn, while the run goes on with a queued one", async () => {
  const { runs, session, fake } = openRuns(), heard: string[] = []
  runs.steer({ text: "News", told: () => void heard.push("steered") })
  runs.send({ text: "Then this", told: () => void heard.push("queued") })
  session.finish()
  await Bun.sleep(0)
  expect(fake.calls).toEqual(["send Go", "steer News", "send Then this"])
  expect(heard).toEqual(["steered"])
  session.finish()
  expect(heard).toEqual(["steered", "queued"])
})

test("a failure after the session went idle settles the turn, so nothing is told in the next one", () => {
  const { runs, session } = openRuns(), heard: boolean[] = []
  runs.steer({ text: "News", told: (reached) => void heard.push(reached) })
  Object.defineProperty(runs.session, "busy", { get: () => false })
  session.emit({ kind: "item", item: { type: "error", id: "e1", message: "Rate limited" } })
  expect(heard).toEqual([true])
})

test("a message that restarts the turn is told once its own turn ends, and is left unread if a stop cuts it first", async () => {
  for (const stops of [false, true]) {
    const { fake, runs, session, ended } = openRuns(), heard: boolean[] = []
    fake.slowInterrupt = true
    runs.restart({ text: "Instead", told: (reached) => void heard.push(reached) })
    if (stops) runs.stop()
    session.emit({ kind: "status", busy: false })
    await Bun.sleep(0)
    expect(heard).toEqual([])
    if (stops) { expect(ended).toEqual([[{ status: "stopped" }, ["Instead"]]]); continue }
    expect(fake.calls.at(-1)).toBe("send Instead")
    session.finish()
    expect(heard).toEqual([true])
  }
})

test("a one-shot run whose agent exits with a subagent still at work fails, and names the subagent", async () => {
  const fake = fakeAgent("claude")
  const driver = fake.make({ coreVersion: "0", publish: () => {}, compactIdle: () => false, presenter: { serverName: "comet", visual: () => undefined, opened: () => undefined, summary: () => undefined, label: (t, s) => s } })
  const run = startRun(driver, "/repo", { settings: { agent: "claude", model: "default", permissionMode: "default" } }, "Go", { request: () => {} }), session = fake.sessions[0]!
  const look = (status: "running" | "stopped") => session.emit({ kind: "subagent.meta", subagent: { id: "s1", description: "Look", status, background: true, startedAt: 1, toolUses: 0 } })
  look("running")
  session.emit({ kind: "item", item: { type: "text", id: "x1", text: "I wait.", done: true } })
  session.finish()
  session.options.onExit!("It exited.")
  look("stopped")
  expect(await run.done).toEqual({ status: "failed", error: "It exited. This work was lost when its process exited, and will not report back: the subagent “Look”.", lastAnswer: "I wait." })
  expect(fake.calls).toEqual(["send Go", "close"])
})

test("startRun closes its session if send throws synchronously", () => {
  const calls: string[] = []
  const brokenDriver = {
    open() {
      return {
        get busy() { return false },
        send() { calls.push("send"); throw new Error("send boom") },
        interrupt: async () => {},
        forceStop: () => false,
        configure: async () => {},
        answerPermission: () => {},
        answerQuestion: () => {},
        close() { calls.push("close") },
      }
    },
  }
  expect(() => startRun(brokenDriver, "/repo", { settings: { agent: "codex", model: "default", permissionMode: "default" } }, "Go", { request: () => {} })).toThrow("send boom")
  expect(calls).toEqual(["send", "close"])
})

test("startRun.stop escalates to close after stopGraceMs if the session does not settle", async () => {
  const fake = fakeAgent("codex")
  fake.slowInterrupt = true
  const driver = fake.make({ coreVersion: "0", publish: () => {}, compactIdle: () => false, presenter: { serverName: "comet", visual: () => undefined, opened: () => undefined, summary: () => undefined, label: (t, s) => s } })
  const run = startRun(driver, "/repo", { settings: { agent: "codex", model: "default", permissionMode: "default" } }, "Go", { request: () => {} }, 40)
  run.stop()
  expect(fake.calls).toEqual(["send Go", "interrupt"])
  expect(await run.done).toEqual({ status: "stopped" })
  expect(fake.calls).toEqual(["send Go", "interrupt", "close"])
})
