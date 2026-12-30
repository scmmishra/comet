import { afterEach, beforeAll, expect, test } from "bun:test"
import { appendFileSync, mkdirSync, readFileSync, realpathSync, statSync, truncateSync, utimesSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import type { ThreadItem } from "@comet/protocol"
import { Transcripts } from "../../src/desktop/transcripts"
import { claudeThreads } from "../../src/drivers/claude/threads"
import { LoopStore } from "../../src/engine/store"
import { tempFolder } from "../../src/test-support"
import { createRng } from "./prng"

const threads = claudeThreads(), START = Date.parse("2026-01-02T03:04:05Z")
const SEEDS = 50
const stores: LoopStore[] = []
afterEach(() => { for (const store of stores.splice(0)) store.close() })
beforeAll(() => { process.env.CLAUDE_CONFIG_DIR ??= tempFolder("claude") })
type Line = Record<string, unknown>

function transcript(project = realpathSync(tempFolder("project"))) {
  const sessionId: string = crypto.randomUUID()
  const file = join(process.env.CLAUDE_CONFIG_DIR!, "projects", project.replace(/[^a-zA-Z0-9]/g, "-"), `${sessionId}.jsonl`)
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, "")
  let last: string | null = null, clock = START
  const made = {
    project, sessionId, file,
    now: () => clock,
    raw: (text: string) => appendFileSync(file, text),
    record: (line: Line) => made.raw(`${JSON.stringify({ sessionId, ...line })}\n`),
    // A record in the chain of messages.
    chained(line: Line) {
      const uuid = crypto.randomUUID()
      made.record({ uuid, parentUuid: last, isSidechain: false, cwd: project, timestamp: new Date((clock += 1_000)).toISOString(), ...line })
      if (!line.isSidechain) last = uuid
      return uuid
    },
    user: (content: unknown, more: Line = {}) => made.chained({ type: "user", message: { role: "user", content }, ...more }),
    reply: (text: string, more: Line = {}) => made.chained({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text }] }, ...more }),
    turn(name: string) { made.user(`Ask ${name}`); made.reply(`Reply ${name}`) },
    exits() { made.record({ type: "last-prompt", lastPrompt: "Ask" }); made.record({ type: "cost-state", costs: {} }) },
    changed: () => threads.changedAt!(project, sessionId),
    // What a stamp of the whole file says: any write counts as a change.
    ofFile: () => { const { mtime, size } = statSync(file); return { stamp: `${mtime.getTime()}:${size}`, at: mtime.getTime() } },
  }
  return made
}

// A thread as Comet has it after a restart, with what it recorded of the transcript so far.
async function restarted(made: ReturnType<typeof transcript>, imported = false) {
  const ls = new LoopStore(":memory:"), id = ls.createThread({ project: made.project, agent: "claude", nativeSessionId: made.sessionId })
  stores.push(ls)
  ls.importItemsById(id, await threads.history(made.project, made.sessionId))
  if (!imported) ls.db.query("UPDATE items SET turn_id = 't' WHERE thread_id = ?").run(id)
  let reads = 0
  const counted = { ...threads, history: (...args: Parameters<typeof threads.history>) => (reads++, threads.history(...args)) }
  const transcripts = new Transcripts({ loopStore: ls } as never, { get: () => ({ threads: counted }) } as never, {} as never, () => {})
  return {
    transcripts, id, reads: () => reads,
    look: () => transcripts.catchUp(ls.getThreadById(id)!, () => true),
    said: () => ls.getItemsById(id).flatMap((i) => (i.type === "user" || i.type === "text" ? [i.text] : [])),
  }
}

const TURN = ["Ask one", "Reply one"], OUTSIDE = ["Ask two", "Reply two"]

test.each([["a thread Comet ran", false], ["an imported thread", true]])("what Claude Code writes as it exits costs no read of the history: %s", async (_, imported) => {
  const made = transcript()
  made.turn("one"); made.exits()
  const { look, reads, transcripts, id } = await restarted(made, imported)
  expect(await look()).toBe(false)
  await transcripts.sawOwnTurn(id)
  made.exits()
  expect(await look()).toBe(false)
  expect(reads()).toBe(0)
})

const TAILS: Record<string, (made: ReturnType<typeof transcript>) => void> = {
  "nothing": () => {},
  "the records of an exit": (made) => made.exits(),
  "more than the first block of other records": (made) => { for (let n = 0; n < 40; n++) made.record({ type: "file-history-snapshot", snapshot: "x".repeat(10_000) }) },
  "a record longer than the first block": (made) => made.record({ type: "file-history-snapshot", snapshot: "x".repeat(700_000) }),
  "a subagent's records": (made) => { made.user("Look", { isSidechain: true }); made.reply("Looked", { isSidechain: true }) },
  "the time the turn took": (made) => void made.chained({ type: "system", subtype: "turn_duration", durationMs: 5 }),
  "a line that is still being written": (made) => made.raw('{"type":"assistant","uuid":"'),
}
test.each(Object.keys(TAILS))("a turn from the CLI comes in once after a restart, when it is followed by %s", async (name) => {
  for (const imported of [false, true]) {
    const made = transcript()
    made.turn("one"); made.exits()
    const { look, said } = await restarted(made, imported)
    made.turn("two"); TAILS[name]!(made)
    expect(await look()).toBe(true)
    expect(said()).toEqual([...TURN, ...OUTSIDE])
    expect(await look()).toBe(false)
    made.exits()
    expect(await look()).toBe(false)
    expect(said()).toEqual([...TURN, ...OUTSIDE])
  }
})

test("a reply that the CLI adds to a turn Comet has read in part comes in", async () => {
  const made = transcript()
  made.turn("one"); made.user("Ask two")
  const { look, said } = await restarted(made, true)
  made.reply("Reply two")
  expect(await look()).toBe(true)
  expect(said()).toEqual([...TURN, ...OUTSIDE])
})

test("a turn after a compaction in the CLI comes in, and the compaction alone adds none", async () => {
  const made = transcript()
  made.turn("one")
  const { look, said, reads } = await restarted(made)
  made.chained({ type: "system", subtype: "compact_boundary", compactMetadata: { trigger: "manual", preTokens: 9 } })
  made.user("This session is being continued from a previous conversation. Summary.", { isCompactSummary: true })
  expect(await look()).toBe(false)
  expect(reads()).toBe(1)
  made.turn("two")
  expect(await look()).toBe(true)
  expect(said()).toEqual([...TURN, ...OUTSIDE])
})

test("a turn that Claude started itself in the CLI comes in", async () => {
  const made = transcript()
  made.turn("one")
  const { look, said } = await restarted(made)
  made.user("<task-notification><summary>The build ended</summary></task-notification>"); made.reply("It passed.")
  expect(await look()).toBe(true)
  expect(said()).toEqual([...TURN, "The build ended", "It passed."])
})

test("a fork made from the transcript costs no read, and a turn the CLI adds to it comes in", async () => {
  const made = transcript()
  made.turn("one"); made.exits()
  const copy = await threads.fork!(made.project, made.sessionId, { title: "Copy" }), fork = { ...made, sessionId: copy, file: join(dirname(made.file), `${copy}.jsonl`) }
  const { look, reads, said } = await restarted(fork)
  expect(await look()).toBe(false)
  expect(reads()).toBe(0)
  const lines = readFileSync(fork.file, "utf8").trim().split("\n").map((line) => JSON.parse(line)), last = lines.findLast((line) => line.type === "assistant")
  appendFileSync(fork.file, `${JSON.stringify({ ...last, type: "user", uuid: crypto.randomUUID(), parentUuid: last.uuid, timestamp: new Date(Date.now() + 1_000).toISOString(), message: { role: "user", content: "Ask two" } })}\n`)
  expect(await look()).toBe(true)
  expect(said()).toEqual([...TURN, "Ask two"])
})

test("the last message is found under the folder of another worktree", async () => {
  const main = realpathSync(tempFolder("repo")), worktree = join(realpathSync(tempFolder("worktrees")), "moved"), git = (...args: string[]) => Bun.$`git -c user.name=t -c user.email=t@t ${args}`.cwd(main).quiet()
  await git("init"); await git("commit", "--allow-empty", "-m", "start"); await git("worktree", "add", worktree)
  const made = transcript(main)
  made.turn("one"); made.exits()
  expect((await threads.changedAt!(worktree, made.sessionId))!.at).toBe(made.now())
})

test("a stale copy in another folder is not taken for the file the SDK reads", async () => {
  const made = transcript()
  made.turn("one"); made.exits()
  const other = join(dirname(dirname(made.file)), "-0-first-of-all")
  mkdirSync(other, { recursive: true })
  writeFileSync(join(other, `${made.sessionId}.jsonl`), `${JSON.stringify({ type: "user", uuid: "stale", timestamp: new Date(START).toISOString(), message: { role: "user", content: "Old" } })}\n`)
  expect((await made.changed())!.at).toBe(made.now())
})

test("text of many bytes at the edge of a block does not hide the last message", async () => {
  // The edge of the first block falls on every byte of the four that make one of these.
  for (let pad = 0; pad < 4; pad++) {
    const made = transcript()
    made.turn("one"); made.reply(`${"x".repeat(pad)}${"\u{1F680}".repeat(20_000)}`)
    const at = made.now()
    made.record({ type: "last-prompt", lastPrompt: "\u{1F680}".repeat(3_000) })
    expect((await made.changed())!.at).toBe(at)
  }
})

const DOUBTS: Record<string, (made: ReturnType<typeof transcript>) => void> = {
  "the last message has no time": (made) => made.reply("Late", { timestamp: undefined }),
  "the last line is cut off": (made) => truncateSync(made.file, statSync(made.file).size - 20),
  "a steer is the last thing in it": (made) => made.chained({ type: "attachment", attachment: { type: "queued_command", prompt: "Also this", commandMode: "prompt" } }),
  "a steer was taken back": (made) => made.record({ type: "queue-operation", operation: "remove", reason: "absorbed_mid_turn", commandUuid: "c" }),
  "a compaction has no summary yet": (made) => made.chained({ type: "system", subtype: "compact_boundary", compactMetadata: {} }),
  "a record hangs from an earlier message, as after a rewind": (made) => made.chained({ type: "system", subtype: "local_command", parentUuid: "earlier" }),
  "it holds no message": (made) => { writeFileSync(made.file, ""); made.record({ type: "summary", summary: "A thread" }) },
}
test.each(Object.keys(DOUBTS))("any write counts as a change if %s", async (name) => {
  const made = transcript()
  made.turn("one"); DOUBTS[name]!(made)
  utimesSync(made.file, new Date(START), new Date(START))
  expect(await made.changed()).toEqual(made.ofFile())
})

test("while the stamp stays the same so does the history, and no message in it is newer than the stamp says", async () => {
  let same = 0, moved = 0
  for (let seed = 1; seed <= SEEDS; seed++) {
    const rng = createRng(seed), made = transcript(), uuids: string[] = []
    const earlier = () => (uuids.length > 1 && rng.bool(0.15) ? { parentUuid: rng.pick(uuids) } : {})
    const steer = (): Line => ({ type: "attachment", attachment: { type: "queued_command", prompt: `Steer ${made.now()}`, commandMode: "prompt", ...(rng.bool() ? { source_uuid: `s${rng.int(1, 3)}` } : {}) } })
    const writes: (() => unknown)[] = [
      () => uuids.push(made.user(`Ask ${made.now()}`, earlier())),
      () => uuids.push(made.reply(`Reply ${made.now()}`, earlier())),
      () => uuids.push(made.user("Meta", { isMeta: true })),
      () => uuids.push(made.user([{ type: "tool_result", tool_use_id: "t", content: "x".repeat(rng.pick([10, 90_000])) }], earlier())),
      () => made.reply("Aside", { isSidechain: true, parentUuid: rng.pick([null, ...uuids]) }),
      () => made.exits(), () => made.exits(),
      () => made.chained({ type: "system", subtype: "turn_duration", ...earlier() }),
      () => made.chained({ type: "attachment", attachment: { type: "todo_reminder" }, ...earlier() }),
      () => made.chained({ type: "progress", ...earlier() }),
      () => made.chained(steer()),
      () => made.record({ type: "queue-operation", operation: "remove", reason: "absorbed_mid_turn", commandUuid: `s${rng.int(1, 3)}` }),
      () => made.chained({ type: "system", subtype: "compact_boundary", compactMetadata: uuids.length ? { preservedSegment: { headUuid: rng.pick(uuids), tailUuid: rng.pick(uuids), anchorUuid: rng.pick(uuids) } } : {} }),
    ]
    made.turn("one")
    let stamp: string | undefined, before: ThreadItem[] | undefined
    for (let step = 0; step < 12; step++) {
      rng.pick(writes)()
      const change = await made.changed(), now = await threads.history(made.project, made.sessionId)
      if (change!.stamp === stamp) { same++; expect(now, `seed ${seed}, step ${step}`).toEqual(before!) } else moved++
      for (const item of now) if (item.type === "user" || item.type === "text") expect(item.at!, `seed ${seed}, step ${step}`).toBeLessThanOrEqual(change!.at)
      stamp = change!.stamp; before = now
    }
  }
  expect(Math.min(same, moved)).toBeGreaterThan(SEEDS)
})
