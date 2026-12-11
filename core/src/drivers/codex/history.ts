import type { ThreadItem } from "@comet/protocol"
import { NULL_PRESENTER, type CometToolPresenter } from "../../engine/driver"
import { resultId } from "../../engine/turn-items"
import { parseJson } from "../../platform/data-files"
import { imageAttachment, threadItems } from "./items"
import type { CodexItem, CodexTurn } from "./protocol"

type UserMessage = Extract<CodexItem, { type: "userMessage" }>
const TOO_LARGE = /^\s*(?:(?:API Error|Error|HTTP|status)(?:\s*:)?\s*)?413\b|\b(?:Request Entity|Payload|Content) Too Large\b/iu
export const REQUEST_TOO_LARGE = "The request was too large for the provider. Start a new thread, or remove large attachments."
export const ENCRYPTED_HISTORY = "Codex could not read this thread's encrypted history. Start a new thread to go on."
export const messageId = (m: UserMessage) => m.clientId ?? m.id

export function historyItems(dir: string, turns: readonly CodexTurn[], presenter: CometToolPresenter = NULL_PRESENTER): ThreadItem[] {
  return turns.flatMap((turn) => {
    const first = turn.items.find((i): i is UserMessage => i.type === "userMessage")
    const items = turn.items.flatMap((item): ThreadItem[] => {
      if (item.type !== "userMessage") return threadItems(dir, item, true, item.completedAtMs ?? undefined, presenter)
      const text = item.content.flatMap((c) => (c.type === "text" ? [c.text] : [])).join("\n"), images = item.content.flatMap(imageAttachment)
      const at = item.startedAtMs ?? (item === first && turn.startedAt ? turn.startedAt * 1000 : undefined)
      return [{ type: "user", id: messageId(item), text, ...(images.length ? { images } : {}), ...(at ? { at } : {}), ...(item === first ? {} : { steered: true }) }]
    })
    return turn.status === "inProgress" ? items : [...items, ...(turn.status === "failed" ? [turnError(turn)] : []), turnResult(turn, first ? messageId(first) : turn.id, false)]
  })
}

export function turnResult(turn: CodexTurn, message: string, stopping: boolean): Extract<ThreadItem, { type: "result" }> {
  const durationMs = turn.durationMs ?? (turn.startedAt !== null && turn.completedAt !== null ? (turn.completedAt - turn.startedAt) * 1000 : 0)
  return { type: "result", id: resultId(message), durationMs, isError: turn.status === "failed", ...(stopping || turn.status === "interrupted" ? { stopped: true } : {}) }
}

export function turnError(turn: CodexTurn): Extract<ThreadItem, { type: "error" }> {
  const short = turn.error?.message ?? "Codex could not finish the turn.", detail = turn.error?.additionalDetails?.trim() || short
  const texts = [short, detail]
  const message = texts.some((t) => TOO_LARGE.test(t)) ? REQUEST_TOO_LARGE : texts.some((t) => parseJson<{ error?: { code?: unknown } }>(t)?.error?.code === "invalid_encrypted_content") ? ENCRYPTED_HISTORY : detail
  return { type: "error", id: `error:${turn.id}`, message }
}
