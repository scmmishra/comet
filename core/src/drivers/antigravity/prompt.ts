import type { ImageAttachment } from "@comet/protocol"
import type { ContentBlock } from "./protocol"

export function promptContent(text: string, images: readonly ImageAttachment[], instructions?: string): ContentBlock[] {
  const words = instructions ? `<comet_instructions>\n${instructions.trim()}\n</comet_instructions>\n\n<user_request>\n${text}\n</user_request>` : text
  return [...(words ? [{ type: "text" as const, text: words }] : []), ...images.map((image) => ({ type: "image" as const, data: image.data, mimeType: image.mediaType }))]
}
