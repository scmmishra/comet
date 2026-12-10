import type { ThreadItem } from "@comet/protocol"
import { NULL_PRESENTER, type CometToolPresenter } from "../../engine/driver"
import { resultId } from "../../engine/turn-items"
import { imageAttachment } from "./input"
import { threadItems } from "./items"
import type { CodexItem, CodexTurn } from "./protocol"

type UserMessage = Extract<CodexItem, { type: "userMessage" }>

export function historyItems(dir: string, turns: readonly CodexTurn[], presenter: CometToolPresenter = NULL_PRESENTER): ThreadItem[] {
  return turns.flatMap((turn) => {
    const messages = turn.items.filter((item): item is UserMessage => item.type === "userMessage")
    const items = turn.items.flatMap((item): ThreadItem[] =>
      item.type === "userMessage" ? [restoredUserItem(item, item === messages[0] ? turn : undefined)] : threadItems(dir, item, true, item.completedAtMs ?? undefined, presenter),
    )
    if (turn.status === "inProgress") return items
    const opener = messages[0] ? messageId(messages[0]) : turn.id
    return [...items, ...(turn.status === "failed" ? [turnError(turn)] : []), turnResult(turn, opener, false)]
  })
}

export const messageId = (message: UserMessage) => message.clientId ?? message.id

export function turnResult(turn: CodexTurn, message: string, stopping: boolean): Extract<ThreadItem, { type: "result" }> {
  const durationMs = turn.durationMs ?? (turn.startedAt !== null && turn.completedAt !== null ? (turn.completedAt - turn.startedAt) * 1000 : 0)
  const stopped = stopping || turn.status === "interrupted"
  return { type: "result", id: resultId(message), durationMs, isError: turn.status === "failed", ...(stopped ? { stopped } : {}) }
}

const REQUEST_TOO_LARGE_STATUS = /^\s*(?:(?:API Error|Error|HTTP|status)(?:\s*:)?\s*)?413\b/iu
const REQUEST_TOO_LARGE_REASON = /\b(?:Request Entity|Payload|Content) Too Large\b/u
export const REQUEST_TOO_LARGE = "The request was too large for the provider. Start a new thread, or remove large attachments."

export const ENCRYPTED_HISTORY = "Codex could not read this thread's encrypted history. Start a new thread to go on."
const ENCRYPTED_HISTORY_CODE = "invalid_encrypted_content"

export function turnError(turn: CodexTurn): Extract<ThreadItem, { type: "error" }> {
  const short = turn.error?.message ?? "Codex could not finish the turn."
  const message = turn.error?.additionalDetails?.trim() || short
  const texts = [short, message]
  const tooLarge = texts.some((text) => REQUEST_TOO_LARGE_STATUS.test(text) || REQUEST_TOO_LARGE_REASON.test(text))
  const unreadable = texts.some((text) => providerCode(text) === ENCRYPTED_HISTORY_CODE)
  return { type: "error", id: `error:${turn.id}`, message: tooLarge ? REQUEST_TOO_LARGE : unreadable ? ENCRYPTED_HISTORY : message }
}

function providerCode(text: string): unknown {
  try {
    return JSON.parse(text)?.error?.code
  } catch {
    return undefined
  }
}

function restoredUserItem(message: UserMessage, opened: CodexTurn | undefined): ThreadItem {
  const text = message.content.flatMap((input) => (input.type === "text" ? [input.text] : [])).join("\n")
  const images = message.content.flatMap(imageAttachment)
  const at = message.startedAtMs ?? (opened?.startedAt ? opened.startedAt * 1000 : undefined)
  return { type: "user", id: messageId(message), text, ...(images.length ? { images } : {}), ...(at ? { at } : {}), ...(opened ? {} : { steered: true }) }
}
