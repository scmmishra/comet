import type { ImageAttachment, ThreadItem } from "@comet/protocol"
import { errorMessage } from "../platform/errors"

type Item<T extends ThreadItem["type"]> = Extract<ThreadItem, { type: T }>
export const upsert = (list: ThreadItem[], item: ThreadItem) => {
  const at = list.findIndex((i) => i.id === item.id)
  if (at < 0) list.push(item)
  else list[at] = item
}
const RESULT_PREFIX = "result:"

export const userItem = (id: string, text: string, images: readonly ImageAttachment[], steered = false): Item<"user"> =>
  ({ type: "user", id, text, ...(images.length ? { images } : {}), at: Date.now(), ...(steered ? { steered: true } : {}) })
export const selfStartedItem = (key: string, text: string, at?: number): Item<"user"> =>
  ({ type: "user", id: `self-started:${key}`, text, selfStarted: true, ...(at !== undefined ? { at } : {}) })
export const resultId = (messageId: string) => `${RESULT_PREFIX}${messageId}`
export const namesMessage = (id: string) => id.startsWith(RESULT_PREFIX)
export const resultMessage = (id: string) => id.slice(RESULT_PREFIX.length)
export const forcedStop = (message?: string): Item<"result"> =>
  ({ type: "result", id: message ? resultId(message) : `forced-stop:${Date.now()}`, durationMs: 0, isError: false, stopped: true })
export const conversationLost = (agent: string) =>
  new Error(`${agent} could not find the earlier conversation. Your next message starts a new conversation in this tab.`)
export const errorItem = (error: unknown): Item<"error"> => ({ type: "error", id: `error-${Date.now()}`, message: errorMessage(error) })
