import type { ThreadItem } from "@comet/protocol"
import { transcriptEntry } from "../engine/handoff"
import { textStart } from "../platform/text"
import type { ReadInput } from "./input"
import type { TaskStatus } from "./status"

const PAGE_BYTES = 30_000

interface PageItem { readonly position: number; readonly kind: ThreadItem["type"]; readonly text: string; readonly cut?: true }

export const resultText = (result: unknown) => JSON.stringify(result, null, 2)
const bytes = (result: unknown) => Buffer.byteLength(resultText(result))

export function threadPage(about: Pick<TaskStatus, "task" | "status">, thread: readonly ThreadItem[], { view, limit, chars, before }: Omit<ReadInput, "task">) {
  const shown = thread.flatMap((item, index): PageItem[] => {
    const position = index + 1, entry = before === undefined || position < before ? transcriptEntry(item) : undefined
    return entry && (view === "activity" || entry.conversation) ? [{ position, kind: item.type, ...start(entry.text, chars) }] : []
  }).reverse()
  const page = (items: readonly PageItem[]) => ({ ...about, items, ...(items.length < shown.length ? { earlierPosition: items.at(-1)!.position } : {}) })
  if (!shown.length) return page([])

  let newest = shown[0]!, size: number
  // JSON escapes and long characters can put one item over the page's size.
  while ((size = bytes(page([newest]))) >= PAGE_BYTES) newest = { ...newest, ...start(newest.text, Math.floor((newest.text.length * PAGE_BYTES) / (size + 1))) }
  const items = [newest]
  for (const item of shown.slice(1, limit)) {
    if (bytes(page([...items, item])) >= PAGE_BYTES) break
    items.push(item)
  }
  return page(items)
}

const start = (text: string, chars: number) => (text.length > chars ? { text: textStart(text, chars), cut: true as const } : { text })
