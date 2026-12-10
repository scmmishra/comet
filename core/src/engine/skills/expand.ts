import type { ThreadItem } from "@comet/protocol"
import type { SkillsRegistry } from "./registry"

/** Harness control commands and built-ins that must pass through unexpanded to the driver/UI. */
export const RESERVED_COMMANDS = new Set(["compact", "clear", "rename", "fork", "rewind", "delete", "model", "help", "cost", "context"])

const OPEN = "<comet-skill>\n"
const CLOSE_TAG = "</comet-skill>"
const CLOSE = `\n${CLOSE_TAG}\n\n`
const LEADING_SKILL = /^\s*\/([a-zA-Z0-9][a-zA-Z0-9._:-]*)(?:\s+([\s\S]*))?$/

/**
 * Expands a leading `/<skill> <args>` user prompt using the unified `SkillsRegistry`,
 * wrapping the injected instructions in `<comet-skill>...</comet-skill>` before the user's raw message.
 * Control commands, filesystem paths, and unknown `/commands` pass through unchanged.
 */
export async function expandSkill(registry: SkillsRegistry, dir: string, text: string): Promise<string> {
  const match = LEADING_SKILL.exec(text)
  if (!match) return text
  const command = match[1]!
  if (RESERVED_COMMANDS.has(command.toLowerCase())) return text

  const loaded = await registry.find(dir, command)
  if (!loaded) return text

  const args = (match[2] ?? "").trim()
  // Use a replacer function so `$&`, `$'`, `` $` ``, and `$$` in user arguments are inserted verbatim.
  const substituted = loaded.body.includes("$ARGUMENTS") ? loaded.body.replaceAll("$ARGUMENTS", () => args) : loaded.body
  const safeBody = substituted.replaceAll(CLOSE_TAG, "</comet-skill >")
  return `${OPEN}Skill: ${loaded.skill.name}\nDirectory: ${loaded.dir}\n\n${safeBody}${CLOSE}${text}`
}

/** Strips the injected `<comet-skill>...</comet-skill>` prefix from user items mirrored to the UI. */
export function stripSkillWrapper(text: string): string {
  if (!text.startsWith(OPEN)) return text
  const end = text.indexOf(CLOSE)
  return end < 0 ? text : text.slice(end + CLOSE.length)
}

export function withoutSkill(item: ThreadItem): ThreadItem {
  if (item.type !== "user") return item
  const text = stripSkillWrapper(item.text)
  return text === item.text ? item : { ...item, text }
}
