import type { Transport } from "./json-rpc"

export function memoryTransport(write: (line: string) => void) {
  const queue: string[] = []
  let wake: (() => void) | undefined
  let closed = false
  const say = (message: object | string) => {
    queue.push(typeof message === "string" ? message : JSON.stringify(message))
    wake?.()
  }
  const hangUp = () => {
    closed = true
    wake?.()
  }
  const transport: Transport = {
    lines: (async function* () {
      while (true) {
        while (queue.length) yield queue.shift()!
        if (closed) return
        await new Promise<void>((resolve) => (wake = resolve))
      }
    })(),
    write,
    close: hangUp,
  }
  return { transport, say, hangUp }
}
