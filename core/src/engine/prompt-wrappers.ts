import type { ThreadItem } from "@comet/protocol"
import { stripHandoffWrapper } from "./handoff"
import { stripSkillWrapper } from "./skills/expand"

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
