import type { SkillsRegistry } from "./registry"

export const RESERVED_COMMANDS = new Set(["compact", "clear", "rename", "fork", "rewind", "delete", "model", "help", "cost", "context"])

const OPEN = "<comet-skill>\n"
const CLOSE_TAG = "</comet-skill>"
const CLOSE = `\n${CLOSE_TAG}\n\n`
const LEADING_SKILL = /^\s*\/([a-zA-Z0-9][a-zA-Z0-9._:-]*)(?:\s+([\s\S]*))?$/

export async function expandSkill(registry: SkillsRegistry, dir: string, text: string): Promise<string> {
  const match = LEADING_SKILL.exec(text)
  if (!match) return text
  const command = match[1]!
  if (RESERVED_COMMANDS.has(command.toLowerCase())) return text

  const loaded = await registry.find(dir, command)
  if (!loaded) return text

  const args = (match[2] ?? "").trim()
  const substituted = loaded.body.includes("$ARGUMENTS") ? loaded.body.replaceAll("$ARGUMENTS", () => args) : loaded.body
  const safeBody = substituted.replaceAll(CLOSE_TAG, "</comet-skill >")
  return `${OPEN}Skill: ${loaded.skill.name}\nDirectory: ${loaded.dir}\n\n${safeBody}${CLOSE}${text}`
}

export function stripSkillWrapper(text: string): string {
  if (!text.startsWith(OPEN)) return text
  const end = text.indexOf(CLOSE)
  return end < 0 ? text : text.slice(end + CLOSE.length)
}
