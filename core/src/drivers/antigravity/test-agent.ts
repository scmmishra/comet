import { memoryTransport } from "../../platform/memory-transport"
import { explainEnd, type Process, type Spawned } from "../../platform/process"
import type { ConfigOption, SessionUpdate } from "./protocol"

type Message = { readonly jsonrpc?: string; readonly id?: number | string; readonly method?: string; readonly params?: any; readonly result?: any; readonly error?: any }
type Handler = (params: any) => unknown

const answered = () => {}

export const FAKE_OPTIONS: ConfigOption[] = [
  {
    id: "model",
    name: "Model",
    category: "model",
    type: "select",
    currentValue: "gemini-pro",
    options: [{ group: "google", options: [{ value: "gemini-pro", name: "Gemini Pro", description: "Google's best" }] }, { value: "claude-sonnet", name: "Claude Sonnet" }],
  },
  { id: "thinking", name: "Thinking", category: "thought_level", type: "select", currentValue: "high", options: [{ value: "low", name: "Low" }, { value: "high", name: "High" }] },
]

export function fakeAcpAgent(handlers: Record<string, Handler> = {}) {
  const written: Message[] = []
  let exit: (code: number) => void = () => {}
  let stderr = ""
  let exitCode = 1
  const stderrListeners: ((line: string) => void)[] = []
  let nextId = 1
  const waiting = new Map<number | string, (result: unknown) => void>()
  const prompts: { end: (stopReason: string) => void; fail: (error: { code: number; message: string; data?: unknown }) => void }[] = []
  const latest = () => prompts.findLast((prompt) => prompt.end !== answered)
  let options = FAKE_OPTIONS

  const { transport, say, hangUp } = memoryTransport((line) => {
    const message: Message = JSON.parse(line)
    written.push(message)
    if (message.method && message.id !== undefined) answer(message)
    else if (!message.method && message.id !== undefined) waiting.get(message.id)?.(message.result)
  })
  const end = () => {
    hangUp()
    exit(exitCode)
  }
  const defaults: Record<string, Handler> = {
    initialize: () => ({ protocolVersion: 1, agentCapabilities: { sessionCapabilities: { resume: {} } }, agentInfo: { name: "fake-acp", version: "1.0.0" } }),
    authenticate: () => ({}),
    "session/new": () => ({ sessionId: "s1", configOptions: options, modes: { currentModeId: "default" } }),
    "session/resume": () => ({ configOptions: options, modes: { currentModeId: "default" } }),
    "session/set_mode": () => ({}),
    "session/set_config_option": ({ configId, value }) => {
      options = options.map((option) => (option.id === configId ? { ...option, currentValue: value } : option))
      return { configOptions: options }
    },
    "session/prompt": () =>
      new Promise((resolve, reject) => {
        const prompt = {
          end: (stopReason: string) => {
            prompt.end = answered
            resolve({ stopReason })
          },
          fail: (error: { code: number; message: string; data?: unknown }) => {
            prompt.end = answered
            reject(error)
          },
        }
        prompts.push(prompt)
      }),
  }
  const answer = (message: Message) => {
    const handler = handlers[message.method!] ?? defaults[message.method!]
    Promise.resolve()
      .then(() => (handler ? handler(message.params) : null))
      .then(
        (result) => say({ jsonrpc: "2.0", id: message.id, result: result ?? null }),
        (error: { code?: number; message?: string; data?: unknown }) =>
          say({ jsonrpc: "2.0", id: message.id, error: { code: error.code ?? -32603, message: error.message ?? "failed", ...(error.data === undefined ? {} : { data: error.data }) } }),
      )
  }

  const program: Spawned = {
    ...transport,
    close: end,
    stderr: () => stderr,
    onStderrLine: (listener) => void stderrListeners.push(listener),
    exited: new Promise<number>((resolve) => (exit = resolve)),
    drained: Promise.resolve(),
    signal: () => null,
  }
  const process: Process = explainEnd(program, "The fake agent")

  return {
    process,
    written,
    sent: (method: string) => written.filter((message) => message.method === method).map((message) => message.params),
    update: (update: SessionUpdate, sessionId = "s1") => say({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update } }),
    request(method: string, params: unknown): Promise<any> {
      const id = `agent-${nextId++}`
      return new Promise((resolve) => {
        waiting.set(id, resolve)
        say({ jsonrpc: "2.0", id, method, params })
      })
    },
    print: (line: string) => say(line),
    printError: (line: string) => stderrListeners.forEach((listener) => listener(line)),
    endTurn: (stopReason = "end_turn", index?: number) => (index === undefined ? latest() : prompts[index])?.end(stopReason),
    failTurn: (message = "Prompt failed", code = -32603, data?: unknown) => latest()?.fail({ code, message, data }),
    die(text = "", code = 1) {
      stderr = text
      exitCode = code
      end()
    },
  }
}
