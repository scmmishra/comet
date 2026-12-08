import { errorMessage } from "../../errors"
import { RpcError } from "../json-rpc"
import { AcpConnection, StartTimeout, type ConnectOptions } from "../acp/connection"
import { choices, modelOption } from "../acp/config-options"
import { CANCELLED } from "../acp/permissions"
import type { AvailableCommand, ConfigOption } from "../acp/protocol"
import type { Process } from "../process"
import { whenAborted } from "../abort"
import { removeSessionFiles } from "./session-files"
import { signInLink } from "./sign-in-link"

/** How long the user has to finish signing in, as in T3 Code. */
const SIGN_IN_TIMEOUT_MS = 5 * 60_000
/** What Google answers for an account whose plan does not include Antigravity. */
const SUBSCRIPTION_REQUIRED = "SUBSCRIPTION_REQUIRED"
/** What Google answers when the user does not approve the sign-in, as T3 Code matches it. */
const DENIED = /access_denied|denied access|cancelled/i
/** JSON-RPC's code for an internal error, which agy answers when it signed in but could not open a session. */
const INTERNAL_ERROR = -32603
/**
 * How long the sign-in waits for Google's link before it hints at the network, as in T3 Code. A sign-in
 * that already holds an account opens its session sooner.
 */
const HINT_MS = 30_000
const STILL_WAITING = "Still waiting for Google after 30 seconds. Check this Mac's network connection."
const NO_MODELS = "Antigravity signed you in, but could not load your account's models. Start sign-in again."

export interface SignInOptions {
  /** How to connect. Its auth method is the Google sign-in. */
  readonly connect: ConnectOptions
  /** The folder the sign-in's session opens in. */
  readonly cwd: string
  /** Opens the Google sign-in link in the browser. */
  readonly open: (link: string) => void
  /** The settings the signed-in session reported, such as the account's models. */
  readonly learn: (options: readonly ConfigOption[], opened: boolean) => void
  /** The modes the signed-in session listed, by the agent's ids. */
  readonly learnModes: (modes: readonly string[]) => void
  /** The commands the signed-in session offers in its folder. */
  readonly learnCommands: (dir: string, commands: readonly AvailableCommand[]) => void
  /** Says what the user may do while the sign-in still waits for Google. */
  readonly hint: (message: string) => void
  /** Aborts when the user stops the sign-in. */
  readonly signal: AbortSignal
  readonly timeoutMs?: number
  readonly hintMs?: number
}

/**
 * Signs the user in to Antigravity with their Google account, on a process started for it. The agent
 * announces Google's link once it authenticates, and Comet opens the link after it checks it. The sign-in
 * is done once the agent opens a session, which also reads the account's models, modes and commands, and
 * each model's thinking levels. It stops when the user stops it or after a timeout. The process ends either way, and the files agy kept for the session go.
 */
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
          // An agent may report the settings a model change brings as an update, not in its answer.
          if (update.sessionUpdate === "config_option_update") options.learn(update.configOptions, false)
          // agy tells its commands only to a session, and this may be the first one since an install.
          if (update.sessionUpdate === "available_commands_update") options.learnCommands(options.cwd, update.availableCommands)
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
  // After a timeout, closing the process fails the sign-in too, and nothing waits for it any more.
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
    // The sign-in's session is no thread, so nothing of it is kept.
    const session = sessionId
    if (session) await process.exited.then(() => removeSessionFiles(session)).catch(() => undefined)
  }
}

/**
 * Selects each model the session did not, then the one it did, as T3 Code does. Antigravity lists a model's
 * thinking levels only while it is selected, so the picker then has every model's levels. A model that
 * fails to select is skipped, since the sign-in itself is done.
 */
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
