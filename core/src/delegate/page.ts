import type { ThreadItem } from "@comet/protocol"
import { transcriptEntry } from "../engine/handoff"
import { textStart } from "../platform/text"
import type { ReadInput } from "./input"
import type { TaskStatus } from "./status"

const PAGE_BYTES = 30_000

interface PageItem { readonly position: number; readonly kind: ThreadItem["type"]; readonly text: string; readonly cut?: true }

export const resultText = (result: unknown) => JSON.stringify(result, null, 2)

/** Reads no further into the thread than the first item that is not on the page. */
export function threadPage(about: Pick<TaskStatus, "task" | "status">, newestFirst: Iterable<{ readonly position: number; readonly item: ThreadItem }>, { view, limit, chars }: Pick<ReadInput, "view" | "limit" | "chars">) {
  const items: PageItem[] = []
  const page = (shown: readonly PageItem[], more: boolean) => ({ ...about, items: shown, ...(more ? { earlierPosition: shown.at(-1)!.position } : {}) })
  // Older items may follow, so a page always leaves room to say so.
  const bytes = (shown: readonly PageItem[]) => Buffer.byteLength(resultText(page(shown, true)))
  for (const { position, item } of newestFirst) {
    const entry = transcriptEntry(item)
    if (!entry || !(view === "activity" || entry.conversation)) continue
    let next: PageItem = { position, kind: item.type, ...start(entry.text, chars) }
    if (items.length && (items.length >= limit || bytes([...items, next]) >= PAGE_BYTES)) return page(items, true)
    // JSON escapes and long characters can put one item over the page's size.
    if (!items.length) for (let size: number; (size = bytes([next])) >= PAGE_BYTES; ) next = { ...next, ...start(next.text, Math.floor((next.text.length * PAGE_BYTES) / (size + 1))) }
    items.push(next)
  }
  return page(items, false)
}

const start = (text: string, chars: number) => (text.length > chars ? { text: textStart(text, chars), cut: true as const } : { text })
