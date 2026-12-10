import { IMAGE_TYPES, type ImageAttachment } from "@comet/protocol"
import type { CodexSkill, UserInput } from "./protocol"

const LEADING_COMMAND = /^\s*\/([^\s/]+)/

export const leadingCommand = (text: string) => LEADING_COMMAND.exec(text)?.[1]

// Codex runs a skill only from a skill item, as its own `$name` mention sends one. The text stays as typed.
export function skillInput(skill: Pick<CodexSkill, "name" | "path">): object {
  return { type: "skill", name: skill.name, path: skill.path }
}

export function userInput(text: string, images: readonly ImageAttachment[]): object[] {
  return [...(text ? [{ type: "text", text, text_elements: [] }] : []), ...images.map((image) => ({ type: "image", url: `data:${image.mediaType};base64,${image.data}` }))]
}

export function imageAttachment(input: UserInput): ImageAttachment[] {
  if (input.type !== "image") return []
  const match = /^data:([^;]+);base64,(.*)$/s.exec(input.url)
  const mediaType = IMAGE_TYPES.find((type) => type === match?.[1])
  return match && mediaType ? [{ mediaType, data: match[2]! }] : []
}
