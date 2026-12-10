import type { AgentAccount } from "@comet/protocol"
import { whenAborted } from "../../platform/abort"
import type { CodexAccount } from "./protocol"
import type { AppServer } from "./server"

const METHODS: Record<Exclude<CodexAccount["type"], "chatgpt">, string> = {
  apiKey: "an API key",
  amazonBedrock: "Amazon Bedrock",
  gcp: "Google Cloud",
}

export function codexAccount(account: CodexAccount | null): AgentAccount | undefined {
  if (!account) return undefined
  if (account.type !== "chatgpt") return { method: METHODS[account.type] ?? account.type }
  return {
    ...(account.email ? { email: account.email } : {}),
    plan: account.planType,
    ...(account.workspaceName ? { organization: account.workspaceName } : {}),
  }
}

const SIGN_IN_TIMEOUT_MS = 5 * 60_000
const WEB_PAGE = /^https?:\/\//i

type LoginStarted = { readonly type: "chatgpt"; readonly loginId: string; readonly authUrl: string } | { readonly type: string }
interface LoginCompleted {
  readonly loginId?: string | null
  readonly success: boolean
  readonly error?: string | null
}

export interface SignInOptions {
  readonly open: (link: string) => void
  readonly signal: AbortSignal
  readonly timeoutMs?: number
}

export async function signInWithChatGpt(server: AppServer, options: SignInOptions) {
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
    if (!server.running) waiting = undefined
    throw error
  } finally {
    clearTimeout(timer)
    stopListening()
    if (waiting) void server.request("account/login/cancel", { loginId: waiting }).catch(() => undefined)
  }
}
