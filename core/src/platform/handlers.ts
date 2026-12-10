import type { ClientMessage, CoreMessage } from "@comet/protocol"

export type Send = (message: CoreMessage) => void

type Of<T extends ClientMessage["type"]> = Extract<ClientMessage, { type: T }>

/** How a part of the core answers the messages it owns, by type. `reply` sends to the client that asked. */
export type Handlers<T extends ClientMessage["type"]> = { readonly [K in T]: (message: Of<K>, reply: Send, signal?: AbortSignal) => unknown }

/** Runs the handler for a message. The message comes from outside, so its type may be one no handler knows. */
export function dispatch(handlers: Partial<Handlers<ClientMessage["type"]>>, message: ClientMessage, reply: Send, signal?: AbortSignal): unknown {
  // TypeScript cannot tell that a handler found by a message's type takes that message.
  const handler = Object.hasOwn(handlers, message.type) ? (handlers[message.type] as (message: ClientMessage, reply: Send, signal?: AbortSignal) => unknown) : undefined
  if (!handler) throw new Error(`Unknown message type: ${message.type}`)
  return handler(message, reply, signal)
}
