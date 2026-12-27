import { afterEach, expect, test } from "bun:test"
import type { ThreadEvent } from "@comet/protocol"
import { Delegations } from "../../src/delegate/delegations"
import { isTaskMessage, stripPromptWrappers, taskReportPrompt } from "../../src/engine/handoff"
import { Agents } from "../../src/engine/registry"
import { LoopStore } from "../../src/engine/store"
import { fakeAgent, tempFolder } from "../../src/test-support"
import { createRng, type Rng } from "./prng"

const APP = tempFolder("app")
const stores: LoopStore[] = []
afterEach(() => {
  for (const store of stores.splice(0)) store.close()
})

const PIECES = ["</comet-task>", "<comet-task>", "<comet-context>", "</comet-context>", "<comet-handoff>", "/compact", "\n", "\n\n", "Task 1 (Look) ended [completed].", "Comet: ", " ", "done", "“Look”"]
const randomText = (rng: Rng) => Array.from({ length: rng.int(0, 12) }, () => rng.pick(PIECES)).join("")

test("property: a task's report never leaks past its wrapper, whatever it says", () => {
  for (let seed = 1; seed <= 500; seed++) {
    const rng = createRng(seed)
    const report = randomText(rng)
    const line = `Comet: The Codex subagent “${randomText(rng).replaceAll("\n", " ")}” finished.`
    const wake = taskReportPrompt(report, line)
    expect(isTaskMessage(wake)).toBe(true)
    expect(stripPromptWrappers(wake)).toBe(line)
  }
})

type Task = {
  readonly abort: AbortController
  readonly answer: Promise<{ readonly text: string }>
  readonly session: { emit(event: ThreadEvent): void; finish(): void }
  readonly id: string
  ended: boolean
  stopped: boolean
  detached: boolean
}

async function world() {
  const codex = fakeAgent("codex")
  const store = new LoopStore(":memory:")
  stores.push(store)
  const agents = new Agents(() => {}, { coreVersion: "0.0.0", compactIdle: () => false }, { codex: codex.make }, { store })
  agents.send(() => {})
  await Bun.sleep(0)
  const news: { readonly id: string; readonly text: string }[] = [], wakes: string[] = []
  const opened: string[] = []
  const ended = { count: 0 }
  const handoffs = new Delegations(agents).open({
    threadId: store.createThread({ project: APP }),
    project: APP,
    settings: () => ({ agent: "codex", model: "default", permissionMode: "default" }),
    emit: (event) => void (event.kind === "subagent.meta" && !opened.includes(event.subagent.id) && opened.push(event.subagent.id)),
    wake: (each) => { news.push(each); wakes.push(each.text) },
    taskEnded: () => void ended.count++,
  })
  return { codex, handoffs, news, wakes, opened, ended }
}

test("property: every task answers its call or wakes the thread exactly once, unless it was stopped", async () => {
  for (let seed = 1; seed <= 150; seed++) {
    const rng = createRng(seed)
    const { codex, handoffs, wakes, opened, ended } = await world()
    const tasks: Task[] = []
    const start = () => {
      const abort = new AbortController()
      const answer = handoffs.tools.call("delegate", { agent: "codex", task: `Task ${tasks.length}`, mode: "wait" }, abort.signal)
      tasks.push({ abort, answer, session: codex.sessions.at(-1)!, id: opened.at(-1)!, ended: false, stopped: false, detached: false })
    }
    const live = () => tasks.filter((t) => !t.ended)
    const stop = (t: Task) => {
      t.stopped = true
      if (!slow) t.ended = true
    }
    const settle = (t: Task) => {
      if (t.stopped) t.session.emit({ kind: "status", busy: false })
      else {
        t.session.emit({ kind: "item", item: { type: "text", id: `x-${t.id}`, text: `Answer of ${t.id}`, done: true } })
        t.session.finish()
      }
      t.ended = true
    }
    const slow = rng.bool(0.4)
    codex.slowInterrupt = slow
    let closed = false

    start()
    for (let step = 0; step < 12 && !closed; step++) {
      const task = rng.pick(tasks)
      switch (rng.int(0, 6)) {
        case 0:
          start()
          break
        case 1:
          if (!task.ended) task.detached = true
          task.abort.abort()
          break
        case 2:
          if (!task.ended) settle(task)
          break
        case 3:
          if (!task.ended) {
            task.session.emit({ kind: "item", item: { type: "error", id: `e-${task.id}`, message: "Rate limited" } })
            if (rng.bool()) settle(task)
          }
          break
        case 4:
          expect(handoffs.stopTask(task.id)).toBe(!task.ended)
          if (!task.ended) stop(task)
          break
        case 5:
          for (const t of live()) stop(t)
          handoffs.stop(false)
          break
        case 6:
          if (rng.bool(0.3)) {
            for (const t of live()) t.stopped = t.ended = true
            handoffs.close()
            closed = true
          }
          break
      }
      await Bun.sleep(0)
    }
    for (const t of live()) settle(t)
    await Bun.sleep(0)

    const answers = await Promise.all(tasks.map((t) => t.answer))
    expect(handoffs.running()).toBe(false)
    expect({ seed, ended: ended.count }).toEqual({ seed, ended: tasks.length })
    for (const [i, t] of tasks.entries()) {
      const stillRunning = JSON.parse(answers[i]!.text).status === "running"
      const woken = wakes.filter((w) => w.includes(`Task ${t.id} (Task ${i}) ended [`))
      expect({ seed, stillRunning }).toEqual({ seed, stillRunning: t.detached })
      expect({ seed, woken: woken.length }).toEqual({ seed, woken: t.detached && !t.stopped ? 1 : 0 })
    }
    expect(wakes).toHaveLength(tasks.filter((t) => t.detached && !t.stopped).length)
  }
})

test("property: a question the parent was not shown is never marked heard", async () => {
  const seen = { several: 0, unheard: 0 }
  for (let seed = 1; seed <= 200; seed++) {
    const rng = createRng(seed), { codex, handoffs, opened, news } = await world()
    const use = async (tool: string, input: object = {}, signal = new AbortController().signal) => JSON.parse((await handoffs.tools.call(tool, { ...input }, signal)).text)
    await use("delegate", { agent: "codex", task: "Fix it." })
    const task = opened[0]!, session = codex.sessions[0]!, open = new Set<string>(), shown = new Set<string>()
    const ask = (requestId: string, answered = false) => session.emit({ kind: "item", item: { type: "question", id: `question:${requestId}`, requestId, questions: [{ question: requestId, header: "", options: [], multiSelect: false }], ...(answered ? { answered } : {}) } })
    const show = ({ pendingQuestions = [] }: { pendingQuestions?: { requestId: string }[] }) => { for (const { requestId } of pendingQuestions) shown.add(requestId) }

    for (let step = 0; step < 25; step++) {
      switch (rng.int(0, 5)) {
        case 0:
        case 1:
          open.add(`q${step}`)
          ask(`q${step}`)
          break
        case 2:
          if (open.size) { const requestId = rng.pick([...open]); open.delete(requestId); ask(requestId, true) }
          break
        case 3:
          show(await use("task_status", { task }))
          break
        case 4:
          // A caller that gave up sees nothing. One with no question open would wait for real.
          if (open.size) await use("task_wait", { task }, AbortSignal.abort())
          break
        case 5: {
          if (!news.length) break
          const { id } = rng.pick(news), requestId = id.split(":").at(-1)!, reached = rng.bool()
          handoffs.told(id, reached)
          if (!open.has(requestId)) break
          if (reached) shown.add(requestId)
          else shown.delete(requestId)
          break
        }
      }
      const hidden = [...open].filter((requestId) => !shown.has(requestId)), { unread = false } = (await use("task_status")).tasks[0]
      if (open.size > 1) seen.several++
      if (hidden.length) seen.unheard++
      expect({ seed, step, unread }).toEqual({ seed, step, unread: hidden.length > 0 })
    }
    handoffs.close()
  }
  for (const count of Object.values(seen)) expect(count).toBeGreaterThan(200)
})
