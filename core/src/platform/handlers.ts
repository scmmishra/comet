import type { ClientMessage, CoreMessage } from "@comet/protocol"

export type Send = (message: CoreMessage) => void
type Of<T extends ClientMessage["type"]> = Extract<ClientMessage, { type: T }>
export type Handlers<T extends ClientMessage["type"]> = { readonly [K in T]: (message: Of<K>, reply: Send, signal?: AbortSignal) => unknown }

export function dispatch(handlers: Partial<Handlers<ClientMessage["type"]>>, message: ClientMessage, reply: Send, signal?: AbortSignal): unknown {
  const handler = Object.hasOwn(handlers, message.type) ? (handlers[message.type] as (message: ClientMessage, reply: Send, signal?: AbortSignal) => unknown) : undefined
  if (!handler) throw new Error(`Unknown message type: ${message.type}`)
  return handler(message, reply, signal)
}

export function actionQueue(broadcast: Send, after: () => Promise<void> | void) {
  let queue = Promise.resolve()
  return (failure: string, change: () => Promise<string | undefined> | string | undefined, refuse = broadcast) => {
    queue = queue.then(async () => {
      try {
        const done = await change()
        if (done) broadcast({ type: "notice", message: done })
      } catch (error) {
        refuse({ type: "error", message: failure, detail: error instanceof Error ? error.message : String(error) })
      }
      try {
        await after()
      } catch (error) {
        broadcast({ type: "error", message: error instanceof Error ? error.message : String(error) })
      }
    })
    return queue
  }
}
