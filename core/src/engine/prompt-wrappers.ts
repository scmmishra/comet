import type { ThreadItem } from "@comet/protocol"
import { stripHandoffWrapper } from "./handoff"
import { stripSkillWrapper } from "./skills/expand"

/**
 * Strips every leading Comet wrapper from user prompt text: a handoff or replay-context transcript and an
 * expanded skill. It repeats until a pass changes nothing, so the wrappers may come in either order.
 */
export function stripPromptWrappers(text: string): string {
  let current = text
  while (true) {
    const next = stripSkillWrapper(stripHandoffWrapper(current))
    if (next === current) return current
    current = next
  }
}

/** Strips any Comet handoff, replay-context, or expanded-skill wrappers from a user item. Other items pass through unchanged. */
export function unwrapUserItem(item: ThreadItem): ThreadItem {
  if (item.type !== "user") return item
  const text = stripPromptWrappers(item.text)
  return text === item.text ? item : { ...item, text }
}
