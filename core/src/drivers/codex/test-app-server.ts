import { memoryTransport } from "../../test-support"
import type { Transport } from "../../platform/json-rpc"
import type { CodexModel } from "./protocol"

type Message = { readonly id?: number | string; readonly method?: string; readonly params?: any; readonly result?: any; readonly error?: { readonly code?: number; readonly message: string; readonly data?: unknown } }
type Answer = (params: any) => unknown

const model = (id: string, displayName: string, extra: Partial<CodexModel> = {}): CodexModel => ({
  id,
  displayName,
  description: `${displayName} model`,
  hidden: false,
  isDefault: false,
  supportedReasoningEfforts: [{ reasoningEffort: "low" }, { reasoningEffort: "high" }],
  defaultReasoningEffort: "low",
  serviceTiers: [{ id: "priority" }],
  ...extra,
})

export const MODELS = [model("gpt-6.1-sol", "GPT-6.1-Sol", { isDefault: true }), model("gpt-6-luna", "GPT-6-Luna", { serviceTiers: [], defaultReasoningEffort: "high" }), model("codex-auto-review", "Auto review", { hidden: true })]

const USER_AGENT = "comet/0.167.0 (Mac OS 26.6.2; arm64) unknown (comet; 0.0.1)"

export function fakeAppServer() {
  const written: Message[] = []
  const answers = new Map<string, Answer>([["initialize", () => ({ userAgent: USER_AGENT })]])
  let current: { say(message: Message): void; hangUp(): void } | undefined
  let launches = 0
  let closed = 0
  let installed = "codex-1"

  const launch = (): Transport => {
    launches++
    const { transport, say, hangUp } = memoryTransport((line) => {
      const message: Message = JSON.parse(line)
      written.push(message)
      const answer = message.method !== undefined && message.id !== undefined ? answers.get(message.method) : undefined
      if (!answer) return
      Promise.resolve()
        .then(() => answer(message.params))
        .then(
          (result) => say({ id: message.id, result }),
          (error: Error & { code?: number; reason?: string; detail?: string }) =>
            say({ id: message.id, error: { ...(error.code === undefined ? {} : { code: error.code }), message: error.reason ?? error.message, ...(error.detail ? { data: error.detail } : {}) } }),
        )
    })
    let ended = false
    const close = () => {
      if (!ended) closed++
      ended = true
      transport.close()
    }
    current = { say, hangUp: close }
    return {
      ...transport,
      close,
    }
  }

  launch.binary = () => installed

  const replies = (id: number | string) => written.filter((message) => message.method === undefined && message.id === id)

  return {
    launch,
    get launches() {
      return launches
    },
    get running() {
      return launches - closed
    },
    answer(method: string, answer: unknown) {
      answers.set(method, typeof answer === "function" ? (answer as Answer) : () => answer)
    },
    sent: (method: string) => written.filter((message) => message.method === method).map((message) => message.params),
    reply: (id: number | string) => replies(id)[0],
    replies,
    notify: (method: string, params: object) => current!.say({ method, params }),
    ask: (id: number | string, method: string, params: object) => current!.say({ id, method, params }),
    hangUp: () => current!.hangUp(),
    upgrade: () => void (installed = `codex-${Number(installed.split("-")[1]) + 1}`),
  }
}
