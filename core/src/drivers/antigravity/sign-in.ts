import { errorMessage } from "../../platform/errors"
import { RpcError } from "../../platform/json-rpc"
import { AcpConnection, StartTimeout, type ConnectOptions } from "./connection"
import { choices, modelOption } from "./config-options"
import { CANCELLED } from "./permissions"
import type { ConfigOption } from "./protocol"
import type { Process } from "../../platform/process"
import { whenAborted } from "../../platform/abort"
import { removeSessionFiles } from "./session-files"
import { signInLink } from "./sign-in-link"

const SIGN_IN_TIMEOUT_MS = 5 * 60_000
const SUBSCRIPTION_REQUIRED = "SUBSCRIPTION_REQUIRED"
const DENIED = /access_denied|denied access|cancelled/i
const INTERNAL_ERROR = -32603
const HINT_MS = 30_000
const STILL_WAITING = "Still waiting for Google after 30 seconds. Check this Mac's network connection."
const NO_MODELS = "Antigravity signed you in, but could not load your account's models. Start sign-in again."

export interface SignInOptions {
  readonly connect: ConnectOptions
  readonly cwd: string
  readonly open: (link: string) => void
  readonly learn: (options: readonly ConfigOption[], opened: boolean) => void
  readonly learnModes: (modes: readonly string[]) => void
  readonly hint: (message: string) => void
  readonly signal: AbortSignal
  readonly timeoutMs?: number
  readonly hintMs?: number
}

export async function signInWithGoogle(process: Process, options: SignInOptions) {
  let opened = false
  let sessionId: string | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  const hint = setTimeout(() => options.hint(STILL_WAITING), options.hintMs ?? HINT_MS)
  const signedIn = (async () => {
    const connection = await AcpConnection.open(
      process,
      {
        update: ({ update }) => {
          if (update.sessionUpdate === "config_option_update") options.learn(update.configOptions, false)
        },
        permission: async () => CANCELLED,
        closed: () => {},
        stray: (line) => {
          const link = signInLink(line)
          if (!link || opened) return
          opened = true
          clearTimeout(hint)
          options.open(link)
        },
      },
      options.connect,
    )
    const setup = await connection.newSession({ cwd: options.cwd, mcpServers: [] }).catch((error: unknown) => {
      throw error instanceof RpcError && error.code === INTERNAL_ERROR && !error.message.includes(SUBSCRIPTION_REQUIRED) ? new Error(NO_MODELS) : error
    })
    clearTimeout(hint)
    sessionId = setup.sessionId
    options.learn(setup.configOptions ?? [], true)
    const modes = setup.modes?.availableModes
    if (modes) options.learnModes(modes.map((mode) => mode.id))
    if (setup.sessionId) await learnThinkingLevels(connection, setup.sessionId, setup.configOptions ?? [], options.learn)
  })()
  signedIn.catch(() => undefined)
  const timedOut = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("Google sign-in timed out. Start sign-in again.")), options.timeoutMs ?? SIGN_IN_TIMEOUT_MS)
  })
  try {
    await Promise.race([signedIn, timedOut, whenAborted(options.signal)])
  } catch (error) {
    if (error instanceof StartTimeout) throw new Error(`${error.message} Start sign-in again.`)
    const message = errorMessage(error)
    if (message.includes(SUBSCRIPTION_REQUIRED)) throw new Error("This Google account has no plan that includes Antigravity.")
    throw error instanceof RpcError && DENIED.test(error.message) ? new Error("Google sign-in was not approved. Start sign-in again.") : error
  } finally {
    clearTimeout(timer)
    clearTimeout(hint)
    process.close()
    const session = sessionId
    if (session) await process.exited.then(() => removeSessionFiles(session)).catch(() => undefined)
  }
}

async function learnThinkingLevels(connection: AcpConnection, sessionId: string, opened: readonly ConfigOption[], learn: SignInOptions["learn"]) {
  const model = modelOption(opened)
  const current = model?.currentValue
  if (!model || typeof current !== "string") return
  const others = choices(model).filter((choice) => choice.value !== current)
  if (!others.length) return
  for (const value of [...others.map((choice) => choice.value), current]) {
    const options = await connection.setConfigOption(sessionId, model.id, value).catch(() => undefined)
    if (options) learn(options, false)
  }
}
