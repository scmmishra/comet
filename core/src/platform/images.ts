import { IMAGE_TYPES, MAX_IMAGE_BYTES, MAX_MESSAGE_IMAGE_BYTES, type ImageAttachment } from "@comet/protocol"

/** The images a message carries, checked where they enter the core, so an agent never gets one it refuses. */
export function checkImages(images: readonly ImageAttachment[]): readonly ImageAttachment[] {
  let total = 0
  for (const image of images) {
    if (!IMAGE_TYPES.includes(image.mediaType)) throw new Error(`The agents read PNG, JPEG, GIF and WebP images, not ${image.mediaType}.`)
    // Four base64 characters hold three bytes.
    const bytes = (image.data.length * 3) / 4
    total += bytes
    if (bytes > MAX_IMAGE_BYTES) throw new Error(`An image can be at most ${MAX_IMAGE_BYTES / 1024 / 1024} MB.`)
  }
  if (total > MAX_MESSAGE_IMAGE_BYTES) throw new Error(`A message's images can be at most ${MAX_MESSAGE_IMAGE_BYTES / 1024 / 1024} MB together.`)
  return images
}
