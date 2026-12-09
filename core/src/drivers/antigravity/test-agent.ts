import { memoryTransport } from "../../test-support"
import { explainEnd, type Process, type Spawned } from "../../platform/process"
import type { ConfigOption, SessionUpdate } from "./protocol"

type Message = { readonly jsonrpc?: string; readonly id?: number | string; readonly method?: string; readonly params?: any; readonly result?: any; readonly error?: any }
type Handler = (params: any) => unknown

/** What a prompt's answer becomes once it is given, so it is given only once. */
const answered = () => {}

/** Settings a fake session reports: two models, of which the first has thinking levels. */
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

/**
 * An ACP agent for tests, as a process that runs no program. It answers the client's requests with
 * `handlers`, else with a default answer, and records every message the client wrote. A prompt waits
 * until the test ends the turn. The test can send updates and requests of its own, print stray lines on
 * stdout or stderr, and end the process.
 */
export function fakeAcpAgent(handlers: Record<string, Handler> = {}) {
  const written: Message[] = []
  let exit: (code: number) => void = () => {}
  let stderr = ""
  let exitCode = 1
  const stderrListeners: ((line: string) => void)[] = []
  let nextId = 1
  const waiting = new Map<number | string, (result: unknown) => void>()
  /** The answer of each prompt the client sent, in order, until it is given. */
  const prompts: { end: (stopReason: string) => void; fail: (error: { code: number; message: string; data?: unknown }) => void }[] = []
  /** The latest prompt still open. */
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
  // As a flavor's launch gives its process, so a test sees the errors a real agent's end gives.
  const process: Process = explainEnd(program, "The fake agent")

  return {
    process,
    /** Every message the client wrote, in order. */
    written,
    /** The params of each request or notification the client sent with `method`. */
    sent: (method: string) => written.filter((message) => message.method === method).map((message) => message.params),
    update: (update: SessionUpdate, sessionId = "s1") => say({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update } }),
    /** Asks the client, and resolves with its answer. */
    request(method: string, params: unknown): Promise<any> {
      const id = `agent-${nextId++}`
      return new Promise((resolve) => {
        waiting.set(id, resolve)
        say({ jsonrpc: "2.0", id, method, params })
      })
    },
    /** Prints a line that is not a message. */
    print: (line: string) => say(line),
    /** Prints a line on stderr. */
    printError: (line: string) => stderrListeners.forEach((listener) => listener(line)),
    /** Ends the turn of the latest prompt still open, or of the `index`th prompt sent, from 0. */
    endTurn: (stopReason = "end_turn", index?: number) => (index === undefined ? latest() : prompts[index])?.end(stopReason),
    /** Answers the latest prompt still open with an RPC error, as an agent that is still alive does. */
    failTurn: (message = "Prompt failed", code = -32603, data?: unknown) => latest()?.fail({ code, message, data }),
    /** Ends the process with `code`, after printing `text` on stderr. */
    die(text = "", code = 1) {
      stderr = text
      exitCode = code
      end()
    },
  }
}
