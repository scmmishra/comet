import type { AgentAccount } from "@comet/protocol"
import { whenAborted, withTimeout } from "../../platform/abort"
import type { CodexAccount } from "./protocol"
import type { AppServer } from "./server"

const METHODS: Record<Exclude<CodexAccount["type"], "chatgpt">, string> = { apiKey: "an API key", amazonBedrock: "Amazon Bedrock", gcp: "Google Cloud" }

export const codexAccount = (a: CodexAccount | null): AgentAccount | undefined =>
  !a ? undefined : a.type !== "chatgpt" ? { method: METHODS[a.type] ?? a.type } : { ...(a.email ? { email: a.email } : {}), plan: a.planType, ...(a.workspaceName ? { organization: a.workspaceName } : {}) }

type LoginStarted = { readonly type: "chatgpt"; readonly loginId: string; readonly authUrl: string } | { readonly type: string }
interface LoginCompleted { readonly loginId?: string | null; readonly success: boolean; readonly error?: string | null }
export interface SignInOptions { readonly open: (link: string) => void; readonly signal: AbortSignal; readonly timeoutMs?: number }

export async function signInWithChatGpt(server: AppServer, options: SignInOptions) {
  const ended = new Map<string, LoginCompleted>()
  let heard: (() => void) | undefined, waiting: string | undefined
  const stopListening = server.on<LoginCompleted>("account/login/completed", (c) => { if (c.loginId) ended.set(c.loginId, c); heard?.() })
  try {
    await server.whileRunning(async () => {
      const started = await server.request<LoginStarted>("account/login/start", { type: "chatgpt" })
      if (!("authUrl" in started) || !/^https?:\/\//i.test(started.authUrl)) throw new Error("Codex gave no sign-in page Comet can open. Start sign-in again.")
      waiting = started.loginId
      options.open(started.authUrl)
      const completed = new Promise<LoginCompleted>((resolve) => { heard = () => { const one = ended.get(started.loginId); if (one) resolve(one) }; heard() })
      const { success, error } = await withTimeout(Promise.race([completed, whenAborted(options.signal)]), options.timeoutMs ?? 5 * 60_000, () => new Error("ChatGPT sign-in timed out. Start sign-in again."))
      waiting = undefined
      if (!success) throw new Error(`Codex could not sign you in to ChatGPT${error ? `: ${error.replace(/\.$/, "")}` : ""}. Start sign-in again.`)
    })
  } catch (error) {
    if (!server.running) waiting = undefined
    throw error
  } finally {
    stopListening()
    if (waiting) void server.request("account/login/cancel", { loginId: waiting }).catch(() => undefined)
  }
}
