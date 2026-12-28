import type { ClientMessage, Question, ThreadEvent, ThreadItem, ThreadRow } from "@comet/protocol"
import { expect, test } from "bun:test"
import { readdirSync } from "node:fs"
import { join } from "node:path"
import { CLIENT_MESSAGES, CORE_MESSAGES } from "../../../protocol/src/fixtures"
import { threadRows } from "../../src/desktop/thread-rows"

// The cases every Comet app replays: `native/src/thread_spec.rs` and CometKit's `ThreadSpecTests.swift`. The thread is tab `t`, on Claude Code.
interface Case {
  readonly why: string
  /** What the agent can do. */
  readonly features: readonly string[]
  readonly status: { readonly busy: boolean; readonly canStop: boolean }
  readonly items: readonly ThreadItem[]
  readonly rows: readonly ThreadRow[]
  readonly steps: readonly Step[]
}
type Step =
  /** Every action the thread offers now, by its item. An item it leaves out offers none. */
  | { readonly offers: Readonly<Record<string, readonly string[]>> }
  /** The user acts on an item, and the app sends exactly these messages. The ids an app makes up, `reqId` and `clientId`, are left out. */
  | { readonly do: string; readonly on: string; readonly sends: readonly ClientMessage[]; readonly with?: readonly (readonly Input[])[] }
  /** The core sends an event. */
  | { readonly gets: ThreadEvent }
/** `with` holds what the user does in each question of an `answer`, in order. */
type Input = { readonly pick: string } | { readonly type: string }

const DIR = join(import.meta.dir, "../../../protocol/spec/thread")
const KEYS = ["why", "features", "status", "items", "rows", "steps"]
const STEPS = [["offers"], ["do", "on", "sends"], ["do", "on", "with", "sends"], ["gets"]].map((keys) => keys.toSorted().join())
const PERMISSION = ["allow", "allow-session", "cancel", "decline"], QUESTION = ["answer", "skip"], MESSAGE = ["fork", "rewind"]

const actionsOf = (item: ThreadItem): readonly string[] =>
  item.type === "permission" ? PERMISSION : item.type === "question" ? QUESTION : item.type === "user" ? MESSAGE : item.type === "changes" ? ["review"]
    : item.type === "visual" ? item.parts.flatMap((part) => (part.type === "actions" ? part.options : [])) : []

function knownKeys(samples: readonly { readonly type: string }[]): Map<string, Set<string>> {
  const known = new Map<string, Set<string>>()
  for (const sample of samples) for (const key of Object.keys(sample)) known.set(sample.type, (known.get(sample.type) ?? new Set()).add(key))
  return known
}
const ITEM_KEYS = knownKeys(CORE_MESSAGES.flatMap((m): readonly ThreadItem[] => (m.type === "session.history" ? m.items : [])))
const MESSAGE_KEYS = knownKeys(CLIENT_MESSAGES)
const strangeKeys = (value: { readonly type: string }, known: Map<string, Set<string>>) => Object.keys(value).filter((key) => !known.get(value.type)?.has(key))

const names = readdirSync(DIR).filter((name) => name.endsWith(".json"))

test("there are cases to replay", () => { expect(names.length).toBeGreaterThan(0) })

test.each(names)("%s is a case the core lays out this way", async (name) => {
  const { items, rows, status, steps, ...rest } = (await Bun.file(join(DIR, name)).json()) as Case
  expect(Object.keys({ items, rows, status, steps, ...rest }).toSorted()).toEqual(KEYS.toSorted())
  expect([...rows]).toEqual(threadRows(items, status.busy))
  expect(items.flatMap((item) => strangeKeys(item, ITEM_KEYS))).toEqual([])

  const byId = new Map(items.map((item) => [item.id, item]))
  for (const step of steps) {
    expect(STEPS).toContain(Object.keys(step).toSorted().join())
    if ("offers" in step) for (const [id, actions] of Object.entries(step.offers)) expect(actionsOf(byId.get(id)!)).toEqual(expect.arrayContaining([...actions]))
    if (!("do" in step)) continue
    const item = byId.get(step.on)!
    expect(actionsOf(item)).toContain(step.do)
    expect(step.sends.flatMap((message) => strangeKeys(message, MESSAGE_KEYS))).toEqual([])
    expect(step.with !== undefined).toBe(step.do === "answer")
    const questions: readonly Question[] = item.type === "question" ? item.questions : []
    step.with?.forEach((inputs, at) => {
      for (const input of inputs) if ("pick" in input) expect(questions[at]!.options.map((option) => option.label)).toContain(input.pick)
    })
  }
})
