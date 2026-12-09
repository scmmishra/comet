import type { AgentAccount } from "@comet/protocol"
import { whenAborted } from "../../platform/abort"
import type { CodexAccount } from "./protocol"
import type { AppServer } from "./server"

/** How Codex signs in without a ChatGPT plan, in the words Comet shows. */
const METHODS: Record<Exclude<CodexAccount["type"], "chatgpt">, string> = {
  apiKey: "an API key",
  amazonBedrock: "Amazon Bedrock",
  gcp: "Google Cloud",
}

/** The account as Comet shows it. Codex reports none when no one is signed in. */
export function codexAccount(account: CodexAccount | null): AgentAccount | undefined {
  if (!account) return undefined
  if (account.type !== "chatgpt") return { method: METHODS[account.type] ?? account.type }
  return {
    ...(account.email ? { email: account.email } : {}),
    plan: account.planType,
    ...(account.workspaceName ? { organization: account.workspaceName } : {}),
  }
}

/** How long the user has to finish signing in, as for Antigravity. */
const SIGN_IN_TIMEOUT_MS = 5 * 60_000
/** A page Comet opens in the browser, as T3 Code checks it. */
const WEB_PAGE = /^https?:\/\//i

/** Codex's answer to `account/login/start` for a ChatGPT sign-in, which waits on the page it names. */
type LoginStarted = { readonly type: "chatgpt"; readonly loginId: string; readonly authUrl: string } | { readonly type: string }
/** How a sign-in ended, as `account/login/completed` says. */
interface LoginCompleted {
  readonly loginId?: string | null
  readonly success: boolean
  readonly error?: string | null
}

export interface SignInOptions {
  /** Opens ChatGPT's sign-in page in the browser. */
  readonly open: (link: string) => void
  /** Aborts when the user stops the sign-in. */
  readonly signal: AbortSignal
  readonly timeoutMs?: number
}

/**
 * Signs the user in to Codex with their ChatGPT account, after T3 Code. Codex serves the page's callback on
 * this Mac and saves the login itself, so Comet opens the page and waits for Codex to say the sign-in ended.
 * A sign-in the user stops, or that times out, asks Codex to stop waiting. One whose app-server ends fails at
 * once, since that app-server served the callback.
 */
export async function signInWithChatGpt(server: AppServer, options: SignInOptions) {
  // Codex may say the sign-in ended before Comet reads its answer to the start, so Comet listens first.
  const ended = new Map<string, LoginCompleted>()
  let heard: (() => void) | undefined
  const stopListening = server.on<LoginCompleted>("account/login/completed", (completed) => {
    if (completed.loginId) ended.set(completed.loginId, completed)
    heard?.()
  })
  let waiting: string | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    await server.whileRunning(async () => {
      const started = await server.request<LoginStarted>("account/login/start", { type: "chatgpt" })
      if (!("authUrl" in started) || !WEB_PAGE.test(started.authUrl)) throw new Error("Codex gave no sign-in page Comet can open. Start sign-in again.")
      const { loginId, authUrl } = started
      waiting = loginId
      options.open(authUrl)
      const completed = new Promise<LoginCompleted>((resolve) => {
        heard = () => {
          const one = ended.get(loginId)
          if (one) resolve(one)
        }
        heard()
      })
      const timedOut = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("ChatGPT sign-in timed out. Start sign-in again.")), options.timeoutMs ?? SIGN_IN_TIMEOUT_MS)
      })
      const { success, error } = await Promise.race([completed, timedOut, whenAborted(options.signal)])
      waiting = undefined
      if (!success) throw new Error(`Codex could not sign you in to ChatGPT${error ? `: ${error.replace(/\.$/, "")}` : ""}. Start sign-in again.`)
    })
  } catch (error) {
    // An app-server that ended has no sign-in left to cancel.
    if (!server.running) waiting = undefined
    throw error
  } finally {
    clearTimeout(timer)
    stopListening()
    if (waiting) void server.request("account/login/cancel", { loginId: waiting }).catch(() => undefined)
  }
}
