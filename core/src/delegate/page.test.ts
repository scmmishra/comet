import { expect, test } from "bun:test"
import type { ThreadItem } from "@comet/protocol"
import { threadPage } from "./page"

const ABOUT = { task: "t", status: "completed" } as const
const reply = (id: string, text: string): ThreadItem => ({ type: "text", id, text, done: true })
const hidden = (id: string): ThreadItem => ({ type: "result", id, durationMs: 1, isError: false })
/** A thread, newest item first, that counts what its reader took. */
function thread(items: readonly ThreadItem[]) {
  const read = { count: 0 }
  return { read, newestFirst: (function* () { for (const [at, item] of items.entries()) { read.count++; yield { position: items.length - at, item } } })() }
}
const ASKED = { view: "messages", limit: 3, chars: 500 } as const

test("a page reads one shown item past its limit, and no more", () => {
  const { read, newestFirst } = thread(Array.from({ length: 1_000 }, (_, at) => reply(`x${at}`, `${at}`)))
  const page = threadPage(ABOUT, newestFirst, ASKED)
  expect(page.items.map(({ position }) => position)).toEqual([1_000, 999, 998])
  expect(page.earlierPosition).toBe(998)
  expect(read.count).toBe(4)
})

test("a page names an older position only if an item of its view is there", () => {
  const items = [reply("a", "a"), hidden("r1"), reply("b", "b"), reply("c", "c"), hidden("r2"), hidden("r3")]
  const last = thread(items)
  expect(threadPage(ABOUT, last.newestFirst, ASKED)).toEqual({ ...ABOUT, items: [6, 4, 3].map((position, at) => ({ position, kind: "text", text: `[Assistant]\n${"abc"[at]}` })) })
  expect(last.read.count).toBe(6)
  expect(threadPage(ABOUT, thread([...items, reply("d", "d")]).newestFirst, ASKED).earlierPosition).toBe(4)
})

test("a page that is full stops at the item that does not fit", () => {
  const { read, newestFirst } = thread(Array.from({ length: 50 }, (_, at) => reply(`x${at}`, "a".repeat(9_000))))
  const page = threadPage(ABOUT, newestFirst, { view: "messages", limit: 50, chars: 20_000 })
  expect(page.items).toHaveLength(3)
  expect(page.earlierPosition).toBe(48)
  expect(read.count).toBe(4)
})
