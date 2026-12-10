import type { ThreadItem } from "@comet/protocol"
import { stripHandoffWrapper } from "./handoff"

// Comet once put a skill's instructions before a message that named it. Threads from then still hold them.
const SKILL_OPEN = "<comet-skill>\n"
const SKILL_CLOSE = "\n</comet-skill>\n\n"

function stripSkillWrapper(text: string): string {
  if (!text.startsWith(SKILL_OPEN)) return text
  const end = text.indexOf(SKILL_CLOSE)
  return end < 0 ? text : text.slice(end + SKILL_CLOSE.length)
}

export function stripPromptWrappers(text: string): string {
  let current = text
  while (true) {
    const next = stripSkillWrapper(stripHandoffWrapper(current))
    if (next === current) return current
    current = next
  }
}

export function unwrapUserItem(item: ThreadItem): ThreadItem {
  if (item.type !== "user") return item
  const text = stripPromptWrappers(item.text)
  return text === item.text ? item : { ...item, text }
}
