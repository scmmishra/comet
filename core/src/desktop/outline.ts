import { isCompactCommand, type StepKind, type ThreadItem } from "@comet/protocol"

// What the rows of a thread read of an item. The core keeps one for each item, for each client that has the thread open, so
// it holds no message and no output. Never keep a slice of one here, since it can keep the whole text in memory.
export type OutlineItem =
  | { readonly type: "user"; readonly id: string; readonly at?: number; readonly isCompact: boolean }
  | { readonly type: "text"; readonly id: string; readonly length: number; readonly isSignOff: boolean }
  | { readonly type: "thinking"; readonly id: string }
  | { readonly type: "tool"; readonly id: string; readonly kind: "read" | "edit"; readonly file: string }
  | { readonly type: "tool"; readonly id: string; readonly kind: Exclude<StepKind, "read" | "edit"> }
  | { readonly type: "result"; readonly id: string; readonly durationMs: number; readonly stopped: boolean }
  | { readonly type: "notice"; readonly id: string; readonly warning: boolean }
  | { readonly type: "permission" | "question" | "compaction" | "error" | "changes" | "visual" | "handoff"; readonly id: string }

const LONGEST_SIGN_OFF = 260
const STRUCTURE = /^#{1,6}\s+\S|^```|^\|.+\|\s*$/m, LIST_ITEM = /^\s*(?:[-*+]|\d+\.)\s+\S/gm

const isSignOff = (text: string) => text.length <= LONGEST_SIGN_OFF && !STRUCTURE.test(text) && (text.match(LIST_ITEM)?.length ?? 0) < 2

export function outline(item: ThreadItem): OutlineItem {
  const { type, id } = item
  switch (type) {
    case "user": return { type, id, at: item.at, isCompact: isCompactCommand(item.text) }
    case "text": { const text = item.text.trim(); return { type, id, length: text.length, isSignOff: isSignOff(text) } }
    case "thinking": return { type, id }
    case "tool": { const { kind } = item; return kind === "read" || kind === "edit" ? { type, id, kind, file: item.file ?? item.summary } : { type, id, kind } }
    case "result": return { type, id, durationMs: item.durationMs, stopped: !!item.stopped }
    case "notice": return { type, id, warning: item.warning }
    default: return { type, id }
  }
}
